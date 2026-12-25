// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"sync"
	"syscall"
	"time"

	et "github.com/easytier/easytier/easytier-go"
	"github.com/easytier/easytier/easytier-go/platform"
)

// EasyTier sees a single datagram link. Host network access, including proxy
// sockets, is intentionally unavailable to the embedded core. The addresses
// below only exist inside the two private stacks, never as system routes.
type directSockets struct {
	mu   sync.Mutex
	link *datagrams
}

func (s *directSockets) ConnectTCP(context.Context, platform.TCPConnectOptions) (net.Conn, error) {
	return nil, os.ErrPermission
}
func (s *directSockets) ListenTCP(_ context.Context, o platform.TCPListenOptions) (net.Listener, error) {
	// The userspace dialer requests one ephemeral source-port reservation.
	// Each stack makes exactly one outgoing connection, so it can be fixed.
	if o.Purpose == platform.TCPListenPortLease {
		return sourcePort{}, nil
	}
	return nil, os.ErrPermission
}

type sourcePort struct{}

func (sourcePort) Accept() (net.Conn, error) { return nil, net.ErrClosed }
func (sourcePort) Close() error              { return nil }
func (sourcePort) Addr() net.Addr            { return &net.TCPAddr{IP: net.IPv4zero, Port: 46511} }
func (s *directSockets) BindUDP(_ context.Context, o platform.UDPBindOptions) (net.PacketConn, error) {
	if o.Purpose != platform.UDPBindDirect && o.Purpose != platform.UDPBindPortBoundListener {
		return nil, os.ErrPermission
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.link == nil {
		return nil, os.ErrPermission
	}
	conn := s.link
	s.link = nil
	return conn, nil
}

type datagrams struct {
	net.Conn
	local, remote *net.UDPAddr
}

func (d *datagrams) LocalAddr() net.Addr { return d.local }
func (d *datagrams) ReadFrom(p []byte) (int, net.Addr, error) {
	n, err := d.Read(p)
	return n, d.remote, err
}
func (d *datagrams) WriteTo(p []byte, addr net.Addr) (int, error) {
	if addr.String() != d.remote.String() {
		return 0, os.ErrPermission
	}
	return d.Write(p)
}

type easyStream struct {
	net.Conn
	host *et.Host
	once sync.Once
}

func (s *easyStream) Close() error {
	var err error
	s.once.Do(func() {
		err = s.Conn.Close()
		s.host.Close(context.Background())
	})
	return err
}

// A new pair gets its own EasyTier network. Only one TCP port is exposed,
// even to the authenticated peer. No TUN, system routes or public relay.
func easyTier(ctx context.Context, stream net.Conn, server bool, name, secret string) (net.Conn, error) {
	local := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 11010}
	remote := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 2), Port: 11011}
	ip := "10.54.0.1/30"
	if !server {
		local, remote = remote, local
		ip = "10.54.0.2/30"
	}
	factory := &directSockets{link: &datagrams{stream, local, remote}}
	host, err := et.New(ctx, et.Options{Platform: platform.Services{Sockets: factory}})
	if err != nil {
		return nil, err
	}
	var conn net.Conn
	defer func() {
		if conn == nil {
			host.Close(context.Background())
		}
	}()
	b := et.NewInstanceConfigBuilder(name).NetworkSecret(secret).Hostname("sendshuttle").
		IPv4(netip.MustParsePrefix(ip)).STUNServers().STUNServersV6().
		P2P(et.P2PPolicy{Disable: true}).Encryption(true).SecureMode()
	if server {
		b.AddListeners("udp://0.0.0.0:11010")
	} else {
		b.AddPeers("udp://" + remote.String())
	}
	cfg, err := b.Build()
	if err != nil {
		return nil, err
	}
	instance, err := host.CreateInstance(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err = instance.Start(ctx); err != nil {
		return nil, err
	}
	conn, err = easyConnect(ctx, instance, server)
	if err != nil {
		return nil, err
	}
	return &easyStream{Conn: conn, host: host}, nil
}

func easyConnect(ctx context.Context, instance *et.Instance, server bool) (net.Conn, error) {
	for {
		var err error
		if server {
			var ln net.Listener
			ln, err = instance.Listen("tcp4", ":41357")
			if err == nil {
				stop := context.AfterFunc(ctx, func() { ln.Close() })
				defer stop()
				defer ln.Close()
				return ln.Accept()
			}
		} else {
			var conn net.Conn
			attempt, cancel := context.WithTimeout(ctx, time.Second)
			conn, err = instance.Dial(attempt, "tcp4", "10.54.0.1:41357")
			cancel()
			if err == nil {
				return conn, nil
			}
		}
		if !errors.Is(err, syscall.ENETUNREACH) && !errors.Is(err, syscall.ECONNREFUSED) && !errors.Is(err, os.ErrDeadlineExceeded) && !errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(60 * time.Millisecond):
		}
	}
}
