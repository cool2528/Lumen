// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"io"
	"net"
	"testing"
	"time"

	et "github.com/easytier/easytier/easytier-go"
	"github.com/easytier/easytier/easytier-go/platform"
	"github.com/easytier/easytier/easytier-go/platform/netstd"
)

func TestRestrictedEasyTier(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 22*time.Second)
	defer cancel()
	cfg := iceOptions{Bind: "127.0.0.1"}
	left, leftInfo, err := gather(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer left.Close()
	right, rightInfo, err := gather(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer right.Close()
	type attempt struct {
		conn net.Conn
		err  error
	}
	results := make(chan attempt, 2)
	for _, server := range []bool{true, false} {
		go func() {
			local, remote := left, rightInfo
			if !server {
				local, remote = right, leftInfo
			}
			if err := addCandidates(local, remote, true); err != nil {
				results <- attempt{nil, err}
				return
			}
			c, err := nominate(ctx, local, remote, server)
			if err != nil {
				results <- attempt{nil, err}
				return
			}
			conn, err := easyTier(ctx, c, server, "ss-test", "test-only-secret")
			results <- attempt{conn, err}
		}()
	}
	var sockets []net.Conn
	for range 2 {
		r := <-results
		if r.err != nil {
			t.Fatalf("open: %v", r.err)
		}
		sockets = append(sockets, r.conn)
		defer r.conn.Close()
	}
	checkDuplex(t, sockets)
}

func checkDuplex(t *testing.T, sockets []net.Conn) {
	t.Helper()
	for i := range 2 {
		conn := sockets[i]
		conn.SetDeadline(time.Now().Add(4 * time.Second))
		if _, err := conn.Write([]byte("testroute")); err != nil {
			t.Fatal(err)
		}
		data := make([]byte, 9)
		sockets[1-i].SetDeadline(time.Now().Add(4 * time.Second))
		if _, err := io.ReadFull(sockets[1-i], data); err != nil || string(data) != "testroute" {
			t.Fatalf("read: %s %v", data, err)
		}
	}
}

func TestOnlyAuthorizedGateway(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 24*time.Second)
	defer cancel()
	filter := &gatewaySockets{dial: func(context.Context) (net.Conn, error) {
		t.Fatal("unexpected dial")
		return nil, nil
	}}
	alias, _ := net.ResolveTCPAddr("tcp", gatewayAlias)
	for _, opt := range []platform.TCPConnectOptions{
		{Purpose: platform.TCPConnectManual, RemoteAddr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 33355}},
		{Purpose: platform.TCPConnectDirect, RemoteAddr: alias},
		{Purpose: platform.TCPConnectProxyNAT, RemoteAddr: alias},
	} {
		if _, err := filter.ConnectTCP(ctx, opt); err == nil {
			t.Fatal("unapproved destination or socket type")
		}
	}

	// Two isolated userspace clients can reach only this third EasyTier node.
	// No public service or external credentials are needed for the test.
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	l.Close()
	gateway, err := et.New(ctx, et.Options{Platform: platform.Services{Sockets: netstd.SocketFactory{}}})
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close(context.Background())
	cfg, err := et.NewInstanceConfigBuilder("public-fixture").NetworkSecret("independent").
		AddListeners("tcp://" + addr).STUNServers().STUNServersV6().
		P2P(et.P2PPolicy{Disable: true}).HolePunching(et.HolePunchingPolicy{}).Build()
	if err != nil {
		t.Fatal(err)
	}
	n, err := gateway.CreateInstance(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err = n.Start(ctx); err != nil {
		t.Fatal(err)
	}
	dial := func(ctx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp4", addr)
	}
	type result struct {
		conn net.Conn
		err  error
	}
	results := make(chan result, 2)
	for _, server := range []bool{false, true} {
		go func() {
			c, err := viaGateway(ctx, server, "ss-test", "private-pair", dial)
			results <- result{c, err}
		}()
	}
	var sockets []net.Conn
	for range 2 {
		r := <-results
		if r.err != nil {
			t.Fatal(r.err)
		}
		sockets = append(sockets, r.conn)
		defer r.conn.Close()
	}
	checkDuplex(t, sockets)
}
