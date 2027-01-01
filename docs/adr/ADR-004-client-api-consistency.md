# ADR-004: Semantik Konsistensi Client API (`set` dan `get`)

**Status**: Accepted
**Date**: 2027-01-01
**Deciders**: spectraVal

---

## Konteks

Client berinteraksi dengan cluster melalui dua endpoint di leader: `POST /client/set` dan `GET /client/get/:key`. Pada implementasi MVP (Milestone 3), keduanya tidak memberi jaminan konsistensi:

- `set` membalas `{ success: true }` begitu entri ditambahkan ke log leader, sebelum follower mana pun menerimanya. Write yang sudah dikonfirmasi ke client masih bisa hilang jika leader mati saat itu.
- `get` membaca langsung dari state machine lokal leader. Leader yang sudah digantikan (tetapi belum tahu), atau leader baru yang belum meng-commit entri dari term sebelumnya, bisa membalas data basi.

Masalah kedua terbukti di cluster nyata: tepat setelah failover, leader baru membalas `{ success: true, value: null }` untuk key yang write-nya sudah dikonfirmasi ter-commit. Karena tujuan utama proyek adalah mendemonstrasikan konsistensi saat terjadi kegagalan (`02-PROJECT_OVERVIEW.md` Bagian 2), client API harus memiliki semantik yang jelas dan dapat dipertanggungjawabkan.

## Opsi yang Dipertimbangkan

### Write (`set`)

#### Opsi W1 - Tunggu commit, dengan timeout
- Leader baru membalas setelah entri ter-commit di mayoritas dan di-apply ke state machine.
- Jika entri belum ter-commit dalam batas waktu tertentu, atau leader turun sebelum commit, client menerima kegagalan dengan status "hasil tidak diketahui".

#### Opsi W2 - Balas langsung dengan index log
- Leader membalas `{ accepted, index }` begitu entri ditambahkan, dan client memantau `commitIndex` sendiri.
- Implementasi server lebih sederhana, tetapi tanggung jawab konsistensi berpindah ke setiap client.

### Read (`get`)

#### Opsi R1 - ReadIndex (paper Raft Bagian 8)
- Sebelum membaca, leader menjalankan satu putaran heartbeat dan hanya membalas jika mayoritas masih mengakui term-nya, serta leader sudah meng-commit entri dari term-nya sendiri.
- Tidak menambah entri log. Pendekatan ini dipakai etcd.

#### Opsi R2 - Read melalui log
- `get` dimasukkan ke log seperti `set` dan dibalas setelah ter-commit.
- Paling mudah dibuktikan benar, tetapi setiap read menambah entri log dan latensinya sama dengan write.

#### Opsi R3 - Tetap membaca state lokal, batasan didokumentasikan
- Tidak ada perubahan kode. Read bisa basi, dan hal ini dicatat sebagai keterbatasan.

## Keputusan

**Opsi W1** dipilih untuk write dengan timeout **2 detik**, dan **Opsi R1 (ReadIndex)** dipilih untuk read. Untuk hasil yang tidak dapat dipastikan (timeout, leader turun, atau kepemimpinan tidak terkonfirmasi), node membalas `success: false` dengan **HTTP 503**. Balasan "Not the leader" tetap HTTP 200 seperti sebelumnya, agar perilaku redirect via `leaderId` tidak berubah.

Alasan utama:
1. **Sesuai tujuan proyek**: kedua opsi memberikan linearizability pada skenario yang didemonstrasikan (leader gagal → re-election → data committed tetap terbaca), sehingga klaim konsistensi di README dapat dipertanggungjawabkan.
2. **Tanggung jawab tetap di server**: W2 memindahkan kerumitan ke client, padahal dashboard dan test skenario adalah client yang paling sering dipakai saat demo.
3. **ReadIndex proporsional**: R2 membuat log tumbuh untuk setiap read, sedangkan R3 membiarkan celah yang justru ingin dibuktikan tidak ada. ReadIndex cukup memanfaatkan heartbeat yang sudah ada dan entri no-op yang ditambahkan leader baru.
4. **Nilai timeout 2 detik** berada di atas target re-election < 1 detik (`02-PROJECT_OVERVIEW.md` Bagian 6), sehingga write tidak gagal hanya karena satu putaran election yang normal.

## Konsekuensi

**Dampak positif:**
- Write yang dibalas sukses dijamin sudah ter-commit di mayoritas node.
- Read tidak pernah mengembalikan data yang lebih lama dari write yang sudah dikonfirmasi, termasuk tepat setelah failover.
- Perilaku ini diuji oleh unit test di `raft-node.test.js` dan test skenario failover.

**Trade-off yang diterima:**
- Latensi `set` naik menjadi minimal satu putaran replikasi (heartbeat ~50 ms), dan `get` membutuhkan satu putaran heartbeat ke semua peer.
- Kegagalan `set` berarti hasil **tidak diketahui**: entri mungkin tetap di-commit oleh leader berikutnya. Tidak ada deduplikasi request (client ID/sequence number), sehingga client yang mengulang `set` bisa menerapkan write yang sama dua kali. Untuk operasi `set` key yang sama ini tidak berbahaya, tetapi akan relevan jika operasi non-idempoten ditambahkan.
- Leader yang terisolasi tetap berstatus `leader` sampai menerima term yang lebih tinggi (tidak ada mekanisme *check quorum*), tetapi tidak dapat melayani `set` maupun `get`.

## Status Terkait

Keputusan ini tidak mengubah ADR-001 (HTTP/JSON) maupun ADR-002 (log in-memory). Karena log tetap in-memory, jaminan di atas berlaku selama node tidak di-restart; node yang di-revive kehilangan state-nya sesuai ADR-002. Perubahan semantik client API di masa depan (misalnya deduplikasi request atau lease-based read) dicatat sebagai ADR baru yang men-supersede ADR ini.
