export class RelayClient {
  constructor(handlers) {
    this.handlers = handlers;
    this.ws = null;
  }

  connect(url, action, { variant, roomCode, name } = {}) {
    this.close();
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      if (action === "create") {
        this.send({ type: "create", variant, name });
      } else {
        this.send({ type: "join", room: roomCode, name });
      }
    };

    this.ws.onerror = () => {
      if (this.handlers.onError) {
        this.handlers.onError("Relay unreachable. Start relay.py or check URL.");
      }
    };

    this.ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (this.handlers.onMessage) {
        this.handlers.onMessage(msg);
      }
    };
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
