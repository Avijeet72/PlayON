const ALLOWED_ORIGIN = "https://playon-cif.pages.dev";

function corsHeaders(origin) {
  const allowed = origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function json(data, status=200, origin=ALLOWED_ORIGIN) {
  return new Response(JSON.stringify(data), {
    status, headers: {...corsHeaders(origin), "Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store"}
  });
}
function randomToken(bytes=24) {
  const array = new Uint8Array(bytes);
  crypto.getRandomValues(array);
  return [...array].map(v=>v.toString(16).padStart(2,"0")).join("");
}
function validRoom(value) {
  return typeof value === "string" && /^[a-f0-9-]{20,50}$/i.test(value);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") {
      return new Response(null, {status:204, headers:corsHeaders(origin)});
    }
    if (origin && origin !== ALLOWED_ORIGIN) return json({error:"Origin not allowed"},403,origin);

    if (url.pathname === "/api/create" && request.method === "POST") {
      const room = crypto.randomUUID();
      const pin = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6,"0");
      const hostToken = randomToken();
      const id = env.ROOMS.idFromName(room);
      const stub = env.ROOMS.get(id);
      const response = await stub.fetch("https://room.internal/create", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({room,pin,hostToken,expiresAt:Date.now()+4*60*60*1000})
      });
      if (!response.ok) return json({error:"Could not create remote room"},500,origin);
      return json({room,pin,hostToken},200,origin);
    }

    if (url.pathname === "/api/join" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({error:"Invalid request"},400,origin); }
      if (!validRoom(body.room) || !/^\d{6}$/.test(String(body.pin || ""))) {
        return json({error:"Invalid room or pairing code"},400,origin);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(body.room));
      const response = await stub.fetch("https://room.internal/join", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({pin:String(body.pin)})
      });
      const data = await response.json();
      return json(data,response.status,origin);
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return json({error:"WebSocket upgrade required"},426,origin);
      const room = url.searchParams.get("room");
      if (!validRoom(room)) return json({error:"Invalid room"},400,origin);
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      return stub.fetch(request);
    }

    return json({service:"PlayON Remote relay",ok:true},200,origin);
  }
};

export class PlayONRemoteRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.hostSocket = null;
    this.remoteSocket = null;
    this.remoteRate = [];
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/create") {
      const data = await request.json();
      await this.state.storage.put("roomData", data);
      return new Response("created");
    }
    if (request.method === "POST" && url.pathname === "/join") {
      const data = await request.json();
      const room = await this.state.storage.get("roomData");
      if (!room || Date.now() > room.expiresAt) return Response.json({error:"Room expired. Create a new QR code."},{status:410});
      if (data.pin !== room.pin) return Response.json({error:"Incorrect pairing code"},{status:403});
      if (room.remoteToken) return Response.json({error:"A phone is already paired. Disconnect it first."},{status:409});
      const remoteToken = randomToken();
      room.remoteToken = remoteToken;
      await this.state.storage.put("roomData", room);
      return Response.json({remoteToken});
    }
    if (url.pathname === "/ws" && request.headers.get("Upgrade") === "websocket") {
      const room = await this.state.storage.get("roomData");
      if (!room || Date.now() > room.expiresAt) return new Response("Room expired",{status:410});
      const role = url.searchParams.get("role");
      const token = url.searchParams.get("token");
      if (!((role === "host" && token === room.hostToken) ||
            (role === "remote" && token === room.remoteToken && !!room.remoteToken))) {
        return new Response("Unauthorized",{status:401});
      }
      const pair = new WebSocketPair();
      const client = pair[0], server = pair[1];
      server.accept();
      server.serializeAttachment({role});
      server.addEventListener("message", event => this.handleMessage(server, event.data));
      server.addEventListener("close", () => this.handleClose(server));
      server.addEventListener("error", () => this.handleClose(server));

      if (role === "host") {
        if (this.hostSocket && this.hostSocket.readyState === WebSocket.OPEN) {
          server.close(4009,"Host already connected");
          return new Response(null,{status:101,webSocket:client});
        }
        this.hostSocket = server;
        if (this.remoteSocket?.readyState === WebSocket.OPEN) {
          this.hostSocket.send(JSON.stringify({type:"remoteConnected"}));
        }
      } else {
        if (this.remoteSocket && this.remoteSocket.readyState === WebSocket.OPEN) {
          server.close(4009,"Remote already connected");
          return new Response(null,{status:101,webSocket:client});
        }
        this.remoteSocket = server;
        if (this.hostSocket?.readyState === WebSocket.OPEN) {
          this.hostSocket.send(JSON.stringify({type:"remoteConnected"}));
        }
      }
      return new Response(null,{status:101,webSocket:client});
    }
    return new Response("Not found",{status:404});
  }

  handleMessage(socket, message) {
    let data;
    try {
      if (typeof message !== "string" || message.length > 12000) return;
      data = JSON.parse(message);
    } catch { return; }
    const role = socket.deserializeAttachment()?.role;
    if (data.type === "ping") {
      try { socket.send(JSON.stringify({type:"pong"})); } catch {}
      return;
    }
    if (role === "remote") {
      const allowed = new Set(["next","previous","play","pause","toggle","mute","unmute",
        "volumeUp","volumeDown","setVolume","playIndex","searchChannels","fullscreen","disconnect"]);
      if (data.type !== "command" || !allowed.has(data.action)) return;
      const now = Date.now();
      this.remoteRate = this.remoteRate.filter(t => now-t < 1000);
      if (this.remoteRate.length >= 18) return;
      this.remoteRate.push(now);
      if (data.action === "setVolume" && (!Number.isFinite(data.value) || data.value < 0 || data.value > 1)) return;
      if (data.action === "playIndex" && (!Number.isInteger(data.index) || data.index < 0 || data.index > 1000000)) return;
      if (data.action === "searchChannels" && typeof data.query !== "string") return;
      if (this.hostSocket?.readyState === WebSocket.OPEN) {
        try { this.hostSocket.send(JSON.stringify(data)); } catch {}
      }
      if (data.action === "disconnect") {
        try { socket.close(1000,"Disconnected"); } catch {}
      }
      return;
    }
    if (role === "host") {
      if (data.type === "host" && data.action === "disconnect") {
        try { this.remoteSocket?.close(1000,"Player disconnected"); } catch {}
        this.remoteSocket = null;
        this.clearRemoteToken();
        return;
      }
      if (!["state","channelResults","hostReady","error"].includes(data.type)) return;
      if (this.remoteSocket?.readyState === WebSocket.OPEN) {
        try { this.remoteSocket.send(JSON.stringify(data)); } catch {}
      }
    }
  }

  async clearRemoteToken() {
    const room = await this.state.storage.get("roomData");
    if (room?.remoteToken) {
      delete room.remoteToken;
      await this.state.storage.put("roomData", room);
    }
  }

  handleClose(socket) {
    const role = socket.deserializeAttachment()?.role;
    if (role === "host") {
      if (this.hostSocket === socket) this.hostSocket = null;
      try { this.remoteSocket?.send(JSON.stringify({type:"remoteDisconnected"})); } catch {}
      try { this.remoteSocket?.close(1000,"Player disconnected"); } catch {}
      this.remoteSocket = null;
    } else if (role === "remote") {
      if (this.remoteSocket === socket) this.remoteSocket = null;
      try { this.hostSocket?.send(JSON.stringify({type:"remoteDisconnected"})); } catch {}
      this.clearRemoteToken();
    }
  }
}
