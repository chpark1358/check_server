"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { CircleCheck, CircleDashed, CircleX, FlaskConical } from "lucide-react";

export function MetricNumber({ value }: { value: number }) {
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = node.current;
    if (!element || !element.getClientRects().length || value <= 0 || !Number.isInteger(value)) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (preference.matches) return;
    let frame = 0;
    const start = performance.now();
    function draw(time: number) {
      const progress = Math.max(0, Math.min(1, (time - start) / 400));
      if (element) element.textContent = String(Math.round(value * (1 - (1 - progress) ** 3)));
      if (progress < 1) frame = requestAnimationFrame(draw);
    }
    function stop() {
      cancelAnimationFrame(frame);
      if (element) element.textContent = String(value);
    }
    const onChange = () => { if (preference.matches) stop(); };
    frame = requestAnimationFrame(draw);
    preference.addEventListener("change", onChange);
    return () => {
      cancelAnimationFrame(frame);
      preference.removeEventListener("change", onChange);
    };
  }, [value]);
  return <><span className="sr-only">{value}</span><span ref={node} aria-hidden="true">{value}</span></>;
}

export function Meter({ value }: { value: number | null }) {
  const ratio = value === null ? 0 : Math.max(0, Math.min(value, 100));
  return <span className="usage-track" aria-hidden="true">
    {value !== null && <i style={{ width: `${ratio}%` }} />}
  </span>;
}

export function UsageRing({ percent }: { percent: number | null }) {
  const ratio = percent === null ? 0 : Math.min(Math.max(0, percent), 100);
  return <div className="usage-ring">
    <svg viewBox="0 0 84 84" aria-hidden="true">
      <circle cx="42" cy="42" r="35" />
      {ratio > 0 && <circle cx="42" cy="42" r="35" pathLength="100"
        className="usage-fill" style={{ "--used": ratio } as CSSProperties} strokeDasharray={`${ratio} 100`} />}
    </svg>
    <strong>{percent === null ? "—" : <><MetricNumber value={percent}/><small>%</small></>}</strong>
  </div>;
}

export function HistoryBreakdown({ total, success, failed, test }: {
  total: number; success: number; failed: number; test: number;
}) {
  const other = Math.max(0, total - success - failed - test);
  const parts = [
    { name: "성공", value: success, Icon: CircleCheck, color: "var(--series-good)" },
    { name: "실패", value: failed, Icon: CircleX, color: "var(--series-fail)" },
    { name: "테스트", value: test, Icon: FlaskConical, color: "var(--series-test)" },
    ...(other ? [{ name: "기타 · 대기", value: other, Icon: CircleDashed, color: "var(--series-other)" }] : []),
  ];
  let offset = 0;
  return <section className="history-stats" aria-label="현재 페이지 처리 결과">
    <div className="event-wheel">
      <svg width="128" height="128" viewBox="0 0 110 110" aria-hidden="true">
        <circle cx="55" cy="55" r="45" fill="none" stroke="#31485e" strokeWidth="9" />
        {parts.map(({ name, value, color }) => {
          if (!value || !total) return null;
          const length = value / total * 360;
          const start = offset;
          offset += length;
          return <circle key={name} cx="55" cy="55" r="45" pathLength="360" fill="none" stroke={color}
            strokeWidth="9" strokeDasharray={`${length - (value === total ? 0 : Math.min(3, length / 6))} 360`} strokeDashoffset={-start}/>;
        })}
      </svg>
      <div>표시<strong><MetricNumber value={total}/>건</strong></div>
    </div>
    {parts.map(({ name, value, Icon, color }) =>
      <div className="history-stat" key={name}>
        <Icon size={17} color={color} aria-hidden="true" />
        <span>{name}</span><strong>{value}건</strong>
      </div>
    )}
    <p>현재 페이지 기준</p>
  </section>;
}
