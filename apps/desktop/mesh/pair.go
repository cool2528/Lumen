// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"time"
)

// Only one-use public values go over the directed room signal. Neither
// Tailscale state nor the network secret is sent to the room service.
type hello struct {
	Certificate []byte   `json:"cert"`
	Key         []byte   `json:"key,omitempty"`
	ICE         *iceInfo `json:"ice,omitempty"`
	Assist      bool     `json:"assist,omitempty"`
	Node        string   `json:"node,omitempty"`
}

type identity struct {
	cert tls.Certificate
	key  *ecdh.PrivateKey
}

var errAuth = errors.New("authentication")

const serviceName = "file.sendshuttle.invalid"

func newIdentity() (*identity, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), DNSNames: []string{serviceName},
		NotBefore: now.Add(-24 * time.Hour), NotAfter: now.Add(24 * time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, pub, priv)
	if err != nil {
		return nil, err
	}
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return &identity{cert: tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, key: key}, nil
}

func (me *identity) networkSecret(session string, key []byte) (string, error) {
	pub, err := ecdh.X25519().NewPublicKey(key)
	if err != nil {
		return "", errAuth
	}
	shared, err := me.key.ECDH(pub)
	if err != nil {
		return "", errAuth
	}
	secret, err := hkdf.Key(sha256.New, shared, []byte(session), "SendShuttle EasyTier v1", 32)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(secret), nil
}

func (me *identity) secure(ctx context.Context, c net.Conn, session string, server bool, peer []byte) (*tls.Conn, string, error) {
	leaf, err := x509.ParseCertificate(peer)
	if err != nil || bytes.Equal(peer, me.cert.Certificate[0]) {
		return nil, "", errAuth
	}
	pool := x509.NewCertPool()
	pool.AddCert(leaf)
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{me.cert},
		VerifyConnection: func(cs tls.ConnectionState) error {
			if !bytes.Equal(cs.PeerCertificates[0].Raw, peer) {
				return errAuth
			}
			return nil
		},
	}
	var stream *tls.Conn
	if server {
		cfg.ClientCAs = pool
		cfg.ClientAuth = tls.RequireAndVerifyClientCert
		stream = tls.Server(c, cfg)
	} else {
		cfg.RootCAs = pool
		cfg.ServerName = serviceName
		stream = tls.Client(c, cfg)
	}
	if err = stream.HandshakeContext(ctx); err != nil {
		return nil, "", errAuth
	}
	state := stream.ConnectionState()
	sas, err := state.ExportKeyingMaterial("EXPORTER-SendShuttle-pair-v1", []byte(session), 8)
	if err != nil {
		return nil, "", errAuth
	}
	return stream, fmt.Sprintf("%06d", binary.BigEndian.Uint64(sas)%1_000_000), nil
}

// Both people must confirm the same TLS session before any file frame.
func confirmPair(ctx context.Context, c net.Conn, decision <-chan bool) error {
	deadline := time.Now().Add(120 * time.Second)
	if err := c.SetDeadline(deadline); err != nil {
		return err
	}
	var ack [1]byte
	received := make(chan error, 1)
	go func() { _, err := io.ReadFull(c, ack[:]); received <- err }()
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	for decision != nil || received != nil {
		select {
		case <-ctx.Done():
			return errAuth
		case <-timer.C:
			return errAuth
		case yes := <-decision:
			if !yes {
				return errAuth
			}
			if _, err := c.Write([]byte{1}); err != nil {
				return errAuth
			}
			decision = nil
		case err := <-received:
			if err != nil || ack[0] != 1 {
				return errAuth
			}
			received = nil
		}
	}
	return c.SetDeadline(time.Time{})
}
