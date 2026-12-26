// SPDX-License-Identifier: AGPL-3.0-only
package main

import "net"

// A full TLS 1.3 record with overhead fits in one IPC message after base64.
const tunnelChunk = 20 * 1024

// The host owns the room and supplies an ordered, peer-scoped WebSocket.
// A room relay carries TLS. A direct connection uses a separate prefix and
// closes this stream after discovery, before opening its file port.
func (p *peer) roomStream() net.Conn {
	local, wire := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer wire.Close()
		buf := make([]byte, tunnelChunk)
		for {
			n, err := wire.Read(buf)
			if err != nil {
				return
			}
			data := map[string]any{"kind": "tunnel", "payload": buf[:n]}
			if p.event(map[string]any{"kind": "signal", "data": data}) != nil {
				return
			}
		}
	}()
	go func() {
		defer wire.Close()
		for {
			select {
			case <-done:
				return
			case data := <-p.tunnel:
				if _, err := wire.Write(data); err != nil {
					return
				}
			}
		}
	}()
	return local
}
