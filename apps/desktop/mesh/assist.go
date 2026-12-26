// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"io"
	"net"
	"os"
	"sync"
	"time"

	et "github.com/easytier/easytier/easytier-go"
	"github.com/easytier/easytier/easytier-go/platform"
)

func agreePath(control net.Conn, server, ready bool) (bool, error) {
	var local, remote [1]byte
	if ready {
		local[0] = 1
	}
	if server {
		if _, err := control.Write(local[:]); err != nil {
			return false, err
		}
	}
	if _, err := io.ReadFull(control, remote[:]); err != nil {
		return false, err
	}
	if remote[0] > 1 {
		return false, errProtocol
	}
	if !server {
		if _, err := control.Write(local[:]); err != nil {
			return false, err
		}
	}
	return ready && remote[0] == 1, nil
}

// A private discovery node for exactly two clients. One arrives over a local
// pipe and one over the existing room. There is no system listener or dialer.
type discoveryNode struct {
	directSockets
	clients chan net.Conn
	closed  chan struct{}
	once    sync.Once
}

func (n *discoveryNode) ListenTCP(_ context.Context, o platform.TCPListenOptions) (net.Listener, error) {
	if o.Purpose != platform.TCPListenDirect {
		return nil, os.ErrPermission
	}
	return n, nil
}
func (n *discoveryNode) Accept() (net.Conn, error) {
	select {
	case c := <-n.clients:
		return c, nil
	case <-n.closed:
		return nil, net.ErrClosed
	}
}
func (n *discoveryNode) Addr() net.Addr { return discoveryAddr }
func (n *discoveryNode) Close() error {
	n.once.Do(func() { close(n.closed) })
	return nil
}

var discoveryAddr = &net.TCPAddr{IP: net.IPv4(192, 0, 2, 3), Port: 33355}

// The SDK expects TCP endpoint metadata even for in-memory streams.
type controlConn struct {
	net.Conn
	local, remote net.Addr
}

func (c *controlConn) LocalAddr() net.Addr  { return c.local }
func (c *controlConn) RemoteAddr() net.Addr { return c.remote }

func discovery(ctx context.Context, control net.Conn, server bool, name, secret string) (net.Conn, func(), error) {
	left := &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 11010}
	right := &net.TCPAddr{IP: net.IPv4(192, 0, 2, 2), Port: 11011}
	if !server {
		return &controlConn{control, right, discoveryAddr}, func() { control.Close() }, nil
	}
	local, inside := net.Pipe()
	n := &discoveryNode{clients: make(chan net.Conn, 2), closed: make(chan struct{})}
	n.clients <- &controlConn{inside, discoveryAddr, left}
	n.clients <- &controlConn{control, discoveryAddr, right}
	b := et.NewInstanceConfigBuilder("aux-" + name).NetworkSecret(secret).SecureMode().
		AddListeners("tcp://" + gatewayAlias).STUNServers().STUNServersV6().
		P2P(et.P2PPolicy{Disable: true}).HolePunching(et.HolePunchingPolicy{})
	host, _, err := startInstance(ctx, n, b)
	if err != nil {
		local.Close()
		inside.Close()
		return nil, nil, err
	}
	return &controlConn{local, left, discoveryAddr}, func() {
		control.Close()
		local.Close()
		inside.Close()
		host.Close(context.Background())
	}, nil
}

// A shared node can advertise a route with cost 2 even if UDP is blocked.
// It must be disconnected before we bind or dial the private file port.
func waitDirect(ctx context.Context, instance *et.Instance, target string) error {
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			routes, err := instance.ListRoute(ctx)
			if err != nil {
				return err
			}
			for _, r := range routes {
				if r.GetHostname() == target && r.GetCost() == 1 && r.GetNextHopPeerId() == r.GetPeerId() {
					return nil
				}
			}
		}
	}
}

func assistedLink(ctx context.Context, control net.Conn, server bool, name, secret string, sockets *punchSockets) (net.Conn, error) {
	local, stop, err := discovery(ctx, control, server, name, secret)
	if err != nil {
		return nil, err
	}
	// One use only. A retry by the core must never reopen the room route.
	take := make(chan net.Conn, 1)
	take <- local
	sockets.dial = func(context.Context) (net.Conn, error) {
		select {
		case c := <-take:
			return c, nil
		default:
			return nil, net.ErrClosed
		}
	}
	me, other := "sender", "receiver"
	if !server {
		me, other = other, me
	}
	b := easyConfig(server, name, secret).SecureMode().Hostname(me).
		AddPeers("tcp://" + gatewayAlias).
		STUNServers(sockets.servers()...).P2P(et.P2PPolicy{Need: true}).
		HolePunching(et.HolePunchingPolicy{UDP: true})
	host, instance, err := startInstance(ctx, sockets, b)
	if err != nil {
		stop()
		return nil, err
	}
	err = waitDirect(ctx, instance, other)
	sockets.discoveryDone.Store(true)
	stop()
	if err != nil {
		host.Close(context.Background())
		return nil, err
	}
	return connectInstance(ctx, host, instance, server)
}
