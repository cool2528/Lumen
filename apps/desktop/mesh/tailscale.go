// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const tailPort = ":41358"

var errTail = errors.New("tailnet unavailable")

func newNode(dir string) *tsnet.Server {
	// Do not import a user's unrelated Tailscale automation, auth keys or
	// control server from the environment of the parent desktop process.
	for _, v := range os.Environ() {
		k, _, _ := strings.Cut(v, "=")
		if strings.HasPrefix(strings.ToUpper(k), "TS_") || strings.HasPrefix(strings.ToUpper(k), "TSNET_") {
			os.Unsetenv(k)
		}
	}
	envknob.SetNoLogsNoSupport()
	return &tsnet.Server{Dir: dir, Hostname: "sendshuttle", Logf: logger.Discard, UserLogf: logger.Discard}
}

func loginURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Host == "login.tailscale.com" && u.User == nil &&
		strings.HasPrefix(u.Path, "/a/") && !strings.ContainsAny(raw, "\r\n\t ")
}

// Executed only for an explicit settings action, outside of any room.
// The browser approves this application node. No auth key goes through JS.
func account(ctx context.Context, s *tsnet.Server, login bool, output io.Writer) error {
	defer s.Close()
	client, err := s.LocalClient()
	if err != nil {
		return err
	}
	if !login {
		return client.Logout(ctx)
	}
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	last := ""
	for {
		st, err := client.StatusWithoutPeers(ctx)
		if err != nil {
			return err
		}
		if st.BackendState == "Running" && len(st.TailscaleIPs) > 0 {
			return nil
		}
		if st.AuthURL != "" && st.AuthURL != last {
			if !loginURL(st.AuthURL) {
				return errTail
			}
			if _, err = fmt.Fprintln(output, st.AuthURL); err != nil {
				return err
			}
			last = st.AuthURL
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

type tailnet struct {
	start      sync.Once
	startErr   error
	server     *tsnet.Server
	listenOnce sync.Once
	listenErr  error
	mu         sync.Mutex
	wait       map[string]chan net.Conn
}

// tsnet requires Close to run after Start. An authorized user may only use
// EasyTier in this room, in which case we never start Tailscale at all.
func (t *tailnet) close() {
	t.start.Do(func() { t.startErr = errTail })
	if t.startErr == nil {
		t.server.Close()
	}
}

func configuredTail(dir string) *tailnet {
	if dir == "" {
		return nil
	}
	if _, err := os.Stat(filepath.Join(dir, "tailscaled.state")); err != nil {
		return nil
	}
	return &tailnet{server: newNode(dir)}
}

// Only an existing peer in the signed-in network can be selected. Room
// signals identify a node for this session without revealing IPs or stable IDs.
func nodeTag(id string, p *ipnstate.PeerStatus) string {
	if p == nil || p.ID == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("SendShuttle tsnet v1/" + id + "/" + string(p.ID)))
	return hex.EncodeToString(sum[:])
}
func findPeer(st *ipnstate.Status, id, tag string) netip.Addr {
	if len(tag) != 64 {
		return netip.Addr{}
	}
	for _, p := range st.Peer {
		if p.Expired || nodeTag(id, p) != tag {
			continue
		}
		for _, ip := range p.TailscaleIPs {
			if ip.Is4() {
				return ip
			}
		}
	}
	return netip.Addr{}
}

func (t *tailnet) resolve(ctx context.Context, id, tag string) (netip.Addr, error) {
	// Both nodes are already online and exchanged their session tags. Give
	// the network map time to catch up, but don't spend the whole connection
	// budget looking for a node in another tailnet. Dial uses the parent ctx.
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	client, err := t.server.LocalClient()
	if err != nil {
		return netip.Addr{}, err
	}
	for {
		st, err := client.Status(ctx)
		if err != nil {
			return netip.Addr{}, err
		}
		if ip := findPeer(st, id, tag); ip.IsValid() {
			return ip, nil
		}
		select {
		case <-ctx.Done():
			return netip.Addr{}, errTail
		case <-time.After(300 * time.Millisecond):
		}
	}
}

// One userspace TCP service for this room. No host listener or subnet routing.
func (t *tailnet) serve() {
	ln, err := t.server.Listen("tcp4", tailPort)
	if err != nil {
		t.listenErr = err
		return
	}
	t.wait = make(map[string]chan net.Conn)
	go func() {
		limit := make(chan struct{}, 16)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			select {
			case limit <- struct{}{}:
				go func() {
					defer func() { <-limit }()
					var header [sessionSize]byte
					conn.SetReadDeadline(time.Now().Add(5 * time.Second))
					if _, err := io.ReadFull(conn, header[:]); err == nil {
						conn.SetReadDeadline(time.Time{})
						t.mu.Lock()
						ch := t.wait[string(header[:])]
						select {
						case ch <- conn:
							t.mu.Unlock()
							return
						default:
						}
						t.mu.Unlock()
					}
					conn.Close()
				}()
			default:
				conn.Close()
			}
		}
	}()
}

func (t *tailnet) connect(ctx context.Context, id string, server bool, exchange func(hello) (hello, error)) (net.Conn, error) {
	if t == nil {
		return nil, errTail
	}
	t.start.Do(func() { t.startErr = t.server.Start() })
	if t.startErr != nil {
		return nil, t.startErr
	}
	st, err := t.server.Up(ctx)
	if err != nil {
		return nil, err
	}
	tag := nodeTag(id, st.Self)
	if tag == "" {
		return nil, errTail
	}
	if server {
		t.listenOnce.Do(t.serve)
		if t.listenErr != nil {
			return nil, t.listenErr
		}
		t.mu.Lock()
		t.wait[id] = make(chan net.Conn, 1)
		t.mu.Unlock()
		defer func() {
			t.mu.Lock()
			ch := t.wait[id]
			delete(t.wait, id)
			t.mu.Unlock()
			select {
			case pending := <-ch:
				pending.Close()
			default:
			}
		}()
	}
	peer, err := exchange(hello{Node: tag})
	if err != nil {
		return nil, err
	}
	if len(peer.Node) != 64 {
		return nil, errTail
	}
	ip, err := t.resolve(ctx, id, peer.Node)
	if err != nil {
		return nil, err
	}
	if !server {
		c, err := t.server.Dial(ctx, "tcp4", ip.String()+tailPort)
		if err != nil {
			return nil, err
		}
		deadline, _ := ctx.Deadline()
		c.SetWriteDeadline(deadline)
		if _, err = io.WriteString(c, id); err != nil {
			c.Close()
			return nil, err
		}
		c.SetWriteDeadline(time.Time{})
		return c, nil
	}
	t.mu.Lock()
	ch := t.wait[id]
	t.mu.Unlock()
	for {
		select {
		case <-ctx.Done():
			return nil, errTail
		case c := <-ch:
			addr, err := netip.ParseAddrPort(c.RemoteAddr().String())
			if err == nil && addr.Addr().Unmap() == ip {
				return c, nil
			}
			c.Close()
		}
	}
}
