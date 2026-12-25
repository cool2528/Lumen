// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net"
	"testing"
	"time"

	"github.com/easytier/easytier/easytier-go/platform"
)

const testID = "abcdefghijklmnop"

type testHost struct {
	t *testing.T
	net.Conn
}

func host(t *testing.T, network *tailnet) testHost {
	a, b := net.Pipe()
	go func() {
		defer b.Close()
		serve(t.Context(), b, b, network)
	}()
	t.Cleanup(func() { a.Close() })
	a.SetDeadline(time.Now().Add(35 * time.Second))
	return testHost{t, a}
}
func (h testHost) send(cmd command) {
	data, err := json.Marshal(cmd)
	if err != nil {
		h.t.Fatal(err)
	}
	if err = writeFrame(h, testID, frame{control, data}); err != nil {
		h.t.Fatal(err)
	}
}

type event struct {
	Kind, State, SAS, Reason string
	Data                     struct{ Hello hello }
}

func (h testHost) event(kind string) event {
	h.t.Helper()
	id, f, err := readFrame(h, true)
	if err != nil {
		h.t.Fatal(err)
	}
	var e event
	if err = json.Unmarshal(f.data, &e); err != nil {
		h.t.Fatal(err)
	}
	if id != testID || f.kind != control || e.Kind != kind {
		h.t.Fatalf("expected %s, got %s (%s)", kind, e.Kind, e.Reason)
	}
	return e
}
func checkTransport(t *testing.T, route string, a, b testHost, deny bool) {
	t.Helper()
	a.send(command{Op: "open", Engine: route, Server: true, ICE: iceOptions{Bind: "127.0.0.1"}})
	b.send(command{Op: "open", Engine: route, ICE: iceOptions{Bind: "127.0.0.1"}})
	first, second := a.event("signal"), b.event("signal")
	if route == "tailscale" && (first.Data.Hello.ICE != nil || len(first.Data.Hello.Node) != 64) {
		t.Fatal("unexpected tailnet signal")
	}
	a.send(command{Op: "signal", Hello: second.Data.Hello})
	b.send(command{Op: "signal", Hello: first.Data.Hello})
	left, right := a.event("pair"), b.event("pair")
	if left.SAS != right.SAS || len(left.SAS) != 6 {
		t.Fatal("mismatched verification code")
	}
	a.send(command{Op: "confirm", Accept: true})
	b.send(command{Op: "confirm", Accept: !deny})
	if deny {
		if b.event("error").Reason != "authentication" || a.event("error").Reason != "authentication" {
			t.Fatal("denial did not terminate the pair")
		}
		return
	}
	if a.event("state").State != "open" || b.event("state").State != "open" {
		t.Fatal("not open")
	}
	for _, pair := range [][2]testHost{{a, b}, {b, a}} {
		for _, kind := range []byte{textFrame, binaryFrame} {
			payload := make([]byte, 16384)
			rand.Read(payload)
			if err := writeFrame(pair[0], testID, frame{kind, payload}); err != nil {
				t.Fatal(err)
			}
			id, f, err := readFrame(pair[1], true)
			if err != nil || id != testID || f.kind != kind || !bytes.Equal(payload, f.data) {
				t.Fatalf("corrupt %s frame (type %d, bytes %d): %v", route, f.kind, len(f.data), err)
			}
		}
	}
	a.send(command{Op: "close"})
	b.send(command{Op: "close"})
}
func TestEasyTierSession(t *testing.T) {
	checkTransport(t, "easytier", host(t, nil), host(t, nil), false)
}
func TestRestrictions(t *testing.T) {
	s := &directSockets{}
	if _, err := s.ConnectTCP(context.Background(), platform.TCPConnectOptions{Purpose: platform.TCPConnectProxyNAT}); err == nil {
		t.Fatal("host proxy allowed")
	}
	if _, err := s.ListenTCP(context.Background(), platform.TCPListenOptions{Purpose: platform.TCPListenDirect}); err == nil {
		t.Fatal("host listener allowed")
	}
	if _, err := s.BindUDP(context.Background(), platform.UDPBindOptions{Purpose: platform.UDPBindDirect}); err == nil {
		t.Fatal("no nominated link")
	}
	if err := addCandidates(nil, &iceInfo{User: "invalid", Password: "invalid-password-for-testing", Candidates: []string{"1 1 udp 1 127.0.0.1 5000 typ host"}}, false); err == nil {
		t.Fatal("unexpected local candidate")
	}
	var buf bytes.Buffer
	writeFrame(&buf, "", frame{control, []byte("untrusted")})
	if _, _, err := readFrame(&buf, false); err == nil {
		t.Fatal("peer injected IPC command")
	}
	if _, err := configuredTail("").connect(context.Background(), testID, false, nil); err != errTail {
		t.Fatal("Tailscale activated without authorization")
	}
}
