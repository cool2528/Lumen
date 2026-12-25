// SPDX-License-Identifier: AGPL-3.0-only

// The Native host owns all file access. This process receives only an
// approved route, directed signals and bounded file-protocol frames on stdin.
package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"regexp"
	"sync"
	"time"
)

const (
	sessionSize = 16
	maxSize     = 64 * 1024
	maxPeers    = 8
	control     = 0
	textFrame   = 1
	binaryFrame = 2
)

var validSession = regexp.MustCompile("^[a-z0-9]{16}$")
var errProtocol = errors.New("invalid frame")

type frame struct {
	kind byte
	data []byte
}

func readFrame(r io.Reader, ipc bool) (id string, f frame, err error) {
	var buf [5 + sessionSize]byte
	n := 5
	if ipc {
		n += sessionSize
	}
	if _, err = io.ReadFull(r, buf[:n]); err != nil {
		return
	}
	size := binary.BigEndian.Uint32(buf[:4])
	f.kind = buf[4]
	if size == 0 || size > maxSize || f.kind > binaryFrame || (!ipc && f.kind == control) || (f.kind == binaryFrame && size > 16384) {
		return "", f, errProtocol
	}
	if ipc {
		id = string(buf[5:])
		if !validSession.MatchString(id) {
			return "", f, errProtocol
		}
	}
	f.data = make([]byte, size)
	_, err = io.ReadFull(r, f.data)
	return
}

func writeFrame(w io.Writer, id string, f frame) error {
	packet := make([]byte, 5+len(id)+len(f.data))
	binary.BigEndian.PutUint32(packet, uint32(len(f.data)))
	packet[4] = f.kind
	copy(packet[5:], id)
	copy(packet[5+len(id):], f.data)
	_, err := w.Write(packet)
	return err
}

type command struct {
	Op      string     `json:"op"`
	Engine  string     `json:"engine"`
	Server  bool       `json:"server"`
	ICE     iceOptions `json:"options"`
	Hello   hello      `json:"hello"`
	Accept  bool       `json:"accept"`
	Payload string     `json:"payload,omitempty"`
}
type output struct {
	mu sync.Mutex
	w  io.Writer
}
type peer struct {
	id       string
	out      *output
	signal   chan hello
	decision chan bool
	queue    chan frame
	tunnel   chan []byte
	stop     context.CancelFunc
}

func (p *peer) send(f frame) error {
	p.out.mu.Lock()
	defer p.out.mu.Unlock()
	return writeFrame(p.out.w, p.id, f)
}
func (p *peer) event(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return p.send(frame{control, data})
}

func (p *peer) connect(ctx context.Context, open command, t *tailnet, me *identity, remote *hello) (net.Conn, error) {
	exchange := func(local hello) (hello, error) {
		local.Certificate = me.cert.Certificate[0]
		if err := p.event(map[string]any{"kind": "signal", "data": map[string]any{"kind": "mesh", "hello": local}}); err != nil {
			return hello{}, err
		}
		select {
		case *remote = <-p.signal:
			if len(remote.Certificate) == 0 || len(remote.Certificate) > 2048 {
				return hello{}, errAuth
			}
			return *remote, nil
		case <-ctx.Done():
			return hello{}, ctx.Err()
		}
	}
	if open.Engine == "tailscale" {
		return t.connect(ctx, p.id, open.Server, exchange)
	}
	if open.Engine == "room" {
		if _, err := exchange(hello{}); err != nil {
			return nil, err
		}
		return p.roomStream(), nil
	}
	if open.Engine == "akkio" {
		other, err := exchange(hello{Key: me.key.PublicKey().Bytes()})
		if err != nil {
			return nil, err
		}
		secret, err := me.networkSecret(p.id, other.Key)
		if err != nil {
			return nil, err
		}
		return viaGateway(ctx, open.Server, "ss-"+p.id, secret, dialAkkio)
	}
	if open.Engine != "easytier" {
		return nil, errProtocol
	}
	agent, info, err := gather(ctx, open.ICE)
	if err != nil {
		return nil, err
	}
	var wire net.Conn
	defer func() {
		if wire == nil {
			agent.Close()
		}
	}()
	other, err := exchange(hello{Key: me.key.PublicKey().Bytes(), ICE: info})
	if err != nil {
		return nil, err
	}
	secret, err := me.networkSecret(p.id, other.Key)
	if err != nil {
		return nil, err
	}
	conn, err := directLink(ctx, agent, other.ICE, open.Server, net.ParseIP(open.ICE.Bind).IsLoopback())
	if err != nil {
		return nil, err
	}
	wire, err = easyTier(ctx, conn, open.Server, "ss-"+p.id, secret)
	return wire, err
}

func (p *peer) run(ctx context.Context, open command, t *tailnet) error {
	me, err := newIdentity()
	if err != nil {
		return err
	}
	var remote hello
	setup, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	wire, err := p.connect(setup, open, t, me, &remote)
	if err != nil {
		return err
	}
	defer wire.Close()
	interrupt := context.AfterFunc(ctx, func() { wire.Close() })
	defer interrupt()
	secure, sas, err := me.secure(setup, wire, p.id, open.Server, remote.Certificate)
	if err != nil {
		return err
	}
	if err := p.event(map[string]string{"kind": "pair", "sas": sas}); err != nil {
		return err
	}
	if err := confirmPair(ctx, secure, p.decision); err != nil {
		return err
	}
	if err := p.event(map[string]string{"kind": "state", "state": "open"}); err != nil {
		return err
	}

	// Reads and writes must progress independently for bidirectional sends.
	go func() {
		defer p.stop()
		for {
			_, f, err := readFrame(secure, false)
			if err != nil || p.send(f) != nil {
				return
			}
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case f := <-p.queue:
			if err := writeFrame(secure, "", f); err != nil {
				return err
			}
		}
	}
}

func serve(ctx context.Context, in io.Reader, out io.Writer, t *tailnet) error {
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	defer func() {
		cancel()
		workers.Wait()
	}()
	peers := map[string]*peer{}
	output := &output{w: out}
	reader := bufio.NewReader(in)
	for {
		id, f, err := readFrame(reader, true)
		if err != nil {
			return err
		}
		p := peers[id]
		if f.kind != control {
			if p != nil {
				select {
				case p.queue <- f:
				default:
					p.stop()
				}
			}
			continue
		}
		var cmd command
		if err = json.Unmarshal(f.data, &cmd); err != nil {
			return err
		}
		switch cmd.Op {
		case "open":
			if p != nil || len(peers) >= maxPeers {
				return errProtocol
			}
			child, stop := context.WithCancel(ctx)
			// At most 4 MiB of unacknowledged data (256 chunks), plus
			// the file protocol's bounded queue of 64 control messages.
			p = &peer{
				id: id, out: output, stop: stop,
				signal: make(chan hello, 1), decision: make(chan bool, 1),
				queue: make(chan frame, 256+64),
			}
			if cmd.Engine == "room" {
				p.tunnel = make(chan []byte, 512)
			}
			peers[id] = p
			workers.Go(func() {
				defer stop()
				err := p.run(child, cmd, t)
				reason := "closed"
				if errors.Is(err, errAuth) {
					reason = "authentication"
				}
				p.event(map[string]string{"kind": "error", "reason": reason})
			})
		case "signal":
			if p != nil {
				select {
				case p.signal <- cmd.Hello:
				default:
					p.stop()
				}
			}
		case "tunnel":
			if p != nil && p.tunnel != nil {
				data, err := base64.StdEncoding.DecodeString(cmd.Payload)
				if err != nil || len(data) == 0 || len(data) > tunnelChunk {
					p.stop()
					continue
				}
				select {
				case p.tunnel <- data:
				default:
					p.stop()
				}
			}
		case "confirm":
			if p != nil {
				select {
				case p.decision <- cmd.Accept:
				default:
					p.stop()
				}
			}
		case "close":
			if p != nil {
				delete(peers, id)
				p.stop()
			}
		default:
			return errProtocol
		}
	}
}

func main() {
	log.SetOutput(io.Discard)
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		io.WriteString(os.Stdout, "SendShuttle Mesh v1 (EasyTier, tsnet)\n")
		return
	}
	ctx := context.Background()
	if len(os.Args) == 3 && (os.Args[1] == "login" || os.Args[1] == "logout") {
		ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		defer cancel()
		go func() { io.Copy(io.Discard, os.Stdin); cancel() }()
		if account(ctx, newNode(os.Args[2]), os.Args[1] == "login", os.Stdout) != nil {
			os.Exit(1)
		}
		return
	}
	var t *tailnet
	if len(os.Args) == 3 && os.Args[1] == "room" {
		t = configuredTail(os.Args[2])
		if t != nil {
			defer t.close()
		}
	} else if len(os.Args) != 1 {
		os.Exit(2)
	}
	if err := serve(ctx, os.Stdin, os.Stdout, t); !errors.Is(err, io.EOF) {
		os.Exit(1)
	}
}
