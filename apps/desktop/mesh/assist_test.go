// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/easytier/easytier/easytier-go/platform"
	"github.com/pion/stun/v4"
)

func TestAssistAgreement(t *testing.T) {
	for _, ready := range [][2]bool{{true, true}, {true, false}, {false, true}, {false, false}} {
		a, b := net.Pipe()
		a.SetDeadline(time.Now().Add(time.Second))
		b.SetDeadline(time.Now().Add(time.Second))
		result := make(chan bool, 2)
		for i, c := range []net.Conn{a, b} {
			go func() {
				defer c.Close()
				direct, err := agreePath(c, i == 0, ready[i])
				result <- err == nil && direct == (ready[0] && ready[1])
			}()
		}
		if !<-result || !<-result {
			t.Fatal("peers disagreed on ICE", ready)
		}
	}
}

// Two virtual NATs. A binding request returns the sender's external mapping.
// All other packets are lost unless both ends have sent to the exact opposite
// endpoint. No real STUN service, third party or host network is used.
type natNetwork struct {
	mu    sync.Mutex
	ports map[netip.AddrPort]*natPort
}
type natHost struct {
	directSockets
	network *natNetwork
	public  netip.Addr
}
type natPacket struct {
	from netip.AddrPort
	body []byte
}
type natPort struct {
	*natHost
	addr netip.AddrPort
	in   chan natPacket
	done chan struct{}
	once sync.Once
	sent map[netip.AddrPort]bool
}

func (h *natHost) BindUDP(_ context.Context, _ platform.UDPBindOptions) (net.PacketConn, error) {
	n := h.network
	n.mu.Lock()
	defer n.mu.Unlock()
	addr := netip.AddrPortFrom(h.public, uint16(40000+len(n.ports)))
	s := &natPort{natHost: h, addr: addr, in: make(chan natPacket, 128), done: make(chan struct{}), sent: map[netip.AddrPort]bool{}}
	n.ports[addr] = s
	return s, nil
}
func (s *natPort) Close() error { s.once.Do(func() { close(s.done) }); return nil }
func (s *natPort) LocalAddr() net.Addr {
	return &net.UDPAddr{IP: net.IPv4zero, Port: int(s.addr.Port())}
}
func (*natPort) SetDeadline(time.Time) error      { return nil }
func (*natPort) SetReadDeadline(time.Time) error  { return nil }
func (*natPort) SetWriteDeadline(time.Time) error { return nil }
func (s *natPort) ReadFrom(b []byte) (int, net.Addr, error) {
	select {
	case <-s.done:
		return 0, nil, net.ErrClosed
	case data := <-s.in:
		return copy(b, data.body), net.UDPAddrFromAddrPort(data.from), nil
	}
}
func (s *natPort) WriteTo(data []byte, to net.Addr) (int, error) {
	dst := to.(*net.UDPAddr).AddrPort()
	dst = netip.AddrPortFrom(dst.Addr().Unmap(), dst.Port())
	var receiver *natPort
	var packet natPacket
	if dst.Port() == 3478 {
		var msg stun.Message
		if err := stun.Decode(data, &msg); err != nil {
			return 0, err
		}
		reply := stun.MustBuild(stun.NewTransactionIDSetter(msg.TransactionID), stun.BindingSuccess,
			&stun.XORMappedAddress{IP: s.public.AsSlice(), Port: int(s.addr.Port())})
		time.Sleep(15 * time.Millisecond)
		packet = natPacket{dst, reply.Raw}
		receiver = s
	} else {
		n := s.network
		n.mu.Lock()
		s.sent[dst] = true
		receiver = n.ports[dst]
		allowed := receiver != nil && receiver.sent[s.addr]
		n.mu.Unlock()
		if !allowed {
			return len(data), nil
		}
		packet = natPacket{s.addr, append([]byte(nil), data...)}
	}
	select {
	case receiver.in <- packet:
	case <-receiver.done:
	default:
	}
	return len(data), nil
}

func TestAssistedEasyTier(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 32*time.Second)
	defer cancel()
	network := &natNetwork{ports: map[netip.AddrPort]*natPort{}}
	ips := [2]netip.Addr{netip.MustParseAddr("192.0.2.11"), netip.MustParseAddr("192.0.2.12")}
	servers := []netip.AddrPort{netip.MustParseAddrPort("192.0.2.101:3478"), netip.MustParseAddrPort("192.0.2.102:3478"), netip.MustParseAddrPort("192.0.2.103:3478")}
	type result struct {
		conn net.Conn
		err  error
	}
	ch := make(chan result, 2)
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	for i, room := range []net.Conn{a, b} {
		go func() {
			udp := &natHost{network: network, public: ips[i]}
			sockets := &punchSockets{udp: udp, peer: ips[1-i], stun: servers}
			c, err := assistedLink(ctx, room, i == 0, "ss-test", "pair-secret", sockets)
			ch <- result{c, err}
		}()
	}
	var pair []net.Conn
	for range 2 {
		r := <-ch
		if r.err != nil {
			t.Fatal(r.err)
		}
		defer r.conn.Close()
		pair = append(pair, r.conn)
	}
	// A route through the discovery node must never be reported as direct.
	if err := a.SetDeadline(time.Now()); err == nil {
		t.Fatal("room was left open")
	}
	checkDuplex(t, pair)
	// Exercise multiple UDP packets after the discovery route disappears.
	payload := bytes.Repeat([]byte("direct file traffic"), 8192)
	for _, conn := range pair {
		conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	sent := make(chan error, 1)
	go func() {
		_, err := pair[0].Write(payload)
		sent <- err
	}()
	received := make([]byte, len(payload))
	if _, err := io.ReadFull(pair[1], received); err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil || !bytes.Equal(received, payload) {
		t.Fatalf("file mismatch after discovery: %v", err)
	}
}

type packetRecorder struct {
	net.PacketConn
	count int
}

func (r *packetRecorder) WriteTo(b []byte, _ net.Addr) (int, error) {
	r.count++
	return len(b), nil
}

func TestPunchProbeLimitPreservesPeerWrites(t *testing.T) {
	server := netip.MustParseAddrPort("192.0.2.2:3478")
	peer := netip.MustParseAddrPort("192.0.2.1:44333")
	policy := &punchSockets{stun: []netip.AddrPort{server}, peer: peer.Addr()}
	wire := &packetRecorder{}
	c := &punchPacket{PacketConn: wire, policy: policy}
	probe := stun.MustBuild(stun.TransactionID, stun.BindingRequest).Raw
	for range maxDiscoveryRequests + 1 {
		if _, err := c.WriteTo(probe, net.UDPAddrFromAddrPort(server)); err != nil {
			t.Fatal(err)
		}
	}
	if wire.count == 0 || wire.count >= maxDiscoveryRequests {
		t.Fatal("missing per-socket discovery limit")
	}
	before := wire.count
	policy.discoveryDone.Store(true)
	c = &punchPacket{PacketConn: wire, policy: policy}
	if _, err := c.WriteTo(probe, net.UDPAddrFromAddrPort(server)); err != nil || wire.count != before {
		t.Fatal("unexpected STUN after discovery")
	}
	if _, err := c.WriteTo([]byte("file"), net.UDPAddrFromAddrPort(peer)); err != nil || wire.count != before+1 {
		t.Fatal("direct channel unusable after discovery")
	}
}

func TestPunchSocketRestrictions(t *testing.T) {
	policy := &punchSockets{peer: netip.MustParseAddr("192.0.2.1"), stun: []netip.AddrPort{netip.MustParseAddrPort("192.0.2.2:3478")}}
	s := &punchPacket{policy: policy}
	for _, addr := range []string{"192.0.2.1:80", "192.0.2.2:3478", "192.0.2.3:45323", "127.0.0.1:8787"} {
		if _, err := s.WriteTo([]byte("data"), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(addr))); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("unexpected access to %s", addr)
		}
	}
	if _, err := policy.BindUDP(t.Context(), platform.UDPBindOptions{Purpose: platform.UDPBindProxyNAT}); !errors.Is(err, os.ErrPermission) {
		t.Fatal("proxy permitted")
	}
}

func TestAssistRequiresPublicMapping(t *testing.T) {
	ctx := t.Context()
	open := command{Assist: true, ICE: iceOptions{STUN: []string{"1.1.1.1:3478"}}}
	candidate := func(addr, kind string) *iceInfo {
		return &iceInfo{Candidates: []string{"1 1 udp 1234 " + addr + " 48550 typ " + kind}}
	}
	for _, addr := range []string{"::1", "10.0.0.1", "100.66.0.2", "198.18.0.1", "192.0.2.1", "240.0.0.1"} {
		if len(assistServers(ctx, open, candidate(addr, "srflx"))) != 0 {
			t.Fatalf("non-public mapping accepted: %s", addr)
		}
	}
	if len(assistServers(ctx, open, candidate("8.8.8.8", "host"))) != 0 {
		t.Fatal("host candidate is not a public mapping")
	}
	public := candidate("8.8.8.8", "srflx")
	if len(assistServers(ctx, open, public)) != 1 {
		t.Fatal("public mapping ignored")
	}
	open.ICE.Ports = [2]uint16{48500, 48500}
	if len(assistServers(ctx, open, public)) != 0 {
		t.Fatal("fixed port must retain normal ICE")
	}
}
