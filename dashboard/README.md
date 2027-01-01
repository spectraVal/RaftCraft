# Dashboard

Dashboard React (Vite) untuk memantau cluster Raft. Setiap 1 detik dashboard membaca `GET /status` dari node A, B, dan C (port 4001–4003), lalu menampilkan role, term, panjang log, commit index, dan leader yang diketahui tiap node. Tombol Kill/Revive memanggil control API orchestrator di port 7000.

## Menjalankan

Jalankan orchestrator lebih dulu (lihat README di root repo), lalu:

```bash
npm install
npm run dev     # http://localhost:8000
```

## Script lain

- `npm run lint`: ESLint
- `npm run build`: build produksi ke `dist/`
