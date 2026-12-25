// SPDX-License-Identifier: AGPL-3.0-only
package main

import "net"

// A full TLS 1.3 record with overhead fits in one IPC message after base64.
const tunnelChunk = 20 * 1024

// The helper has no room credentials. It exchanges only TLS bytes with the
// host, which supplies an ordered, peer-scoped WebSocket path. Closing the
// local TLS endpoint unblocks the reader, even after the setup context ends.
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
