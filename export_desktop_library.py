import json
import os
import sqlite3

DB_PATH = r"D:\Creations\LucaMusic\runtime\lucamusic.db"
OUT_PATH = r"D:\Creations\LucaMusicIphone\lucamusic_library.json"

def main():
    if not os.path.exists(DB_PATH):
        print(f"Database not found at {DB_PATH}")
        return

    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()

    cur.execute("""
        SELECT video_id as id, video_id, title, artist, album, duration, duration_formatted, thumbnail_url as thumbnail, added_at
        FROM liked_songs
        ORDER BY added_at DESC
    """)
    likes = [dict(r) for r in cur.fetchall()]

    cur.execute("""
        SELECT video_id as id, video_id, title, artist, album, duration, duration_formatted, thumbnail_url as thumbnail, played_at
        FROM history
        ORDER BY played_at DESC
        LIMIT 100
    """)
    history = [dict(r) for r in cur.fetchall()]
    conn.close()

    payload = {
        "likes": likes,
        "history": history
    }
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)

    print(f"Exported {len(likes)} liked songs and {len(history)} history tracks to {OUT_PATH}")

if __name__ == "__main__":
    main()
