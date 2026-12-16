import asyncio
import json
import os
import random
import websockets

# code -> {"variant": "TAG"|"ICE", "players": [{"id": str, "name": str, "score": int, "ws": ws}]}
ROOMS = {}

def make_code():
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    while True:
        code = "".join(random.choice(alphabet) for _ in range(4))
        if code not in ROOMS:
            return code

def clean_name(raw_name, fallback):
    name = "".join(ch for ch in str(raw_name or "").strip().upper() if ch.isalnum() or ch in " _-")
    return name[:12] if name else fallback

def public_players(room):
    return [{"id": p["id"], "name": p["name"], "score": p["score"]} for p in room["players"]]

async def broadcast(room, payload, exclude_ws=None):
    raw = json.dumps(payload)
    for p in list(room["players"]):
        if p["ws"] is not exclude_ws:
            try:
                await p["ws"].send(raw)
            except websockets.ConnectionClosed:
                pass

async def handler(ws):
    room_code = None
    player_id = None
    try:
        async for raw in ws:
            msg = json.loads(raw)
            mtype = msg.get("type")

            if mtype == "create":
                room_code = make_code()
                variant = "ICE" if msg.get("variant") == "ICE" else "TAG"
                player_id = "p1"
                name = clean_name(msg.get("name"), "PLAYER 1")
                ROOMS[room_code] = {
                    "variant": variant,
                    "players": [{"id": player_id, "name": name, "score": 0, "ws": ws}],
                }
                await ws.send(
                    json.dumps(
                        {
                            "type": "welcome",
                            "room": room_code,
                            "playerId": player_id,
                            "variant": variant,
                            "players": public_players(ROOMS[room_code]),
                        }
                    )
                )

            elif mtype == "join":
                code = str(msg.get("room", "")).upper()[:4]
                room = ROOMS.get(code)
                if not room:
                    await ws.send(json.dumps({"type": "error", "message": "Room not found."}))
                    continue
                max_players = 6 if room["variant"] == "ICE" else 2
                if len(room["players"]) >= max_players:
                    await ws.send(json.dumps({"type": "error", "message": "Room is full."}))
                    continue

                room_code = code
                slot = len(room["players"]) + 1
                player_id = f"p{slot}_{random.randint(10, 99)}"
                name = clean_name(msg.get("name"), f"PLAYER {slot}")
                room["players"].append({"id": player_id, "name": name, "score": 0, "ws": ws})

                await ws.send(
                    json.dumps(
                        {
                            "type": "welcome",
                            "room": room_code,
                            "playerId": player_id,
                            "variant": room["variant"],
                            "players": public_players(room),
                        }
                    )
                )
                await broadcast(
                    room,
                    {
                        "type": "roster",
                        "variant": room["variant"],
                        "players": public_players(room),
                    },
                    exclude_ws=ws,
                )

            elif room_code and room_code in ROOMS:
                room = ROOMS[room_code]
                if mtype == "start":
                    room["variant"] = msg.get("variant", room["variant"])
                    await broadcast(room, msg)
                elif mtype == "score":
                    deltas = msg.get("deltas", {})
                    for p in room["players"]:
                        p["score"] += int(deltas.get(p["id"], 0))
                    await broadcast(
                        room,
                        {
                            "type": "roster",
                            "variant": room["variant"],
                            "players": public_players(room),
                        },
                    )
                else:
                    msg["from"] = player_id
                    await broadcast(room, msg, exclude_ws=ws)
    finally:
        if room_code and room_code in ROOMS:
            room = ROOMS[room_code]
            room["players"] = [p for p in room["players"] if p["ws"] is not ws]
            if not room["players"]:
                del ROOMS[room_code]
            else:
                await broadcast(
                    room,
                    {
                        "type": "roster",
                        "variant": room["variant"],
                        "players": public_players(room),
                    },
                )

async def main():
    port = int(os.environ.get("PORT", 8765))
    async with websockets.serve(handler, "0.0.0.0", port):
        print(f"SIGNAL TAG relay listening on ws://0.0.0.0:{port}")
        await asyncio.Future()

if __name__ == "__main__":
    asyncio.run(main())
