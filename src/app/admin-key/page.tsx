"use client";

// 매시간 수집(/api/cron/hourly) 키 해시 등록용 임시 관리자 도구.
// 관리자 세션이 있어야 등록이 됩니다(API가 쿠키 검증). 사용 후 삭제 예정.
import { useState } from "react";

export default function AdminHourlyKeyPage() {
  const [key, setKey] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  async function loadStatus() {
    try {
      const res = await fetch("/api/admin/hourly-key", { cache: "no-store" });
      const j = await res.json();
      if (!res.ok) { setStatus(`상태 조회 실패: ${j.error || res.status}`); return; }
      setStatus(`등록됨: ${j.registered ? "예" : "아니오"} / 갱신: ${j.updatedAt || "-"} / 마지막 매시간 실행: ${j.hourlyLast?.ranAt || "-"}`);
    } catch {
      setStatus("상태 조회 실패(네트워크)");
    }
  }

  async function submit() {
    const raw = key.trim();
    if (!/^[0-9a-f]{64}$/.test(raw)) { setMsg("64자리 소문자 hex 키를 넣어 주세요"); return; }
    setBusy(true);
    setMsg("");
    try {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
      const sha256 = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
      const res = await fetch("/api/admin/hourly-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha256 }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) { setMsg(`등록 완료 (sha256 ${sha256.slice(0, 16)}…)`); await loadStatus(); }
      else setMsg(`실패: ${j.error || res.status}`);
    } catch (e) {
      setMsg(`오류: ${e instanceof Error ? e.message : "알 수 없음"}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 640, margin: "40px auto", padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 20, fontWeight: 700 }}>매시간 수집 키 해시 등록</h1>
      <p style={{ fontSize: 13, color: "#666", marginTop: 8 }}>
        새 키 원문(64자리 hex)을 넣으면 SHA-256 해시만 서버에 저장합니다. 키 원문은 저장되지 않습니다.
      </p>
      <textarea
        value={key}
        onChange={(e) => setKey(e.target.value)}
        placeholder="openssl rand -hex 32 결과"
        style={{ width: "100%", height: 80, marginTop: 16, padding: 12, fontFamily: "monospace", fontSize: 13, border: "1px solid #ddd", borderRadius: 10 }}
      />
      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <button onClick={submit} disabled={busy} style={{ padding: "10px 18px", borderRadius: 10, border: "none", background: "#F26522", color: "#fff", fontWeight: 600, cursor: "pointer" }}>
          {busy ? "등록 중…" : "등록"}
        </button>
        <button onClick={loadStatus} disabled={busy} style={{ padding: "10px 18px", borderRadius: 10, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>
          현재 상태 확인
        </button>
      </div>
      {msg && <p style={{ fontSize: 13, marginTop: 14, color: msg.startsWith("등록 완료") ? "#2F9E44" : "#C92A2A" }}>{msg}</p>}
      {status && <p style={{ fontSize: 12, marginTop: 10, color: "#666" }}>{status}</p>}
    </main>
  );
}
