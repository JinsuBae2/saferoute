/**
 * AI 설명과 근거 목록의 내부 ID를 화면 이름으로 바꾼다.
 * 모델에는 ID만 주므로(토큰을 아끼고 근거 대조가 정확하다) 문장에 "CAM-F2-CORR-W", "EMERGENCY"가 그대로 나온다.
 * 보여 줄 때만 바꾸고, 이름표를 모르는 ID는 그대로 둔다. 문장의 뜻이나 근거는 건드리지 않는다.
 */
import type { Building, BuildingDisplay } from "@contracts";

const WORDS: Record<string, string> = {
  EMERGENCY: "화재 대응", NORMAL: "평상시", DEGRADED: "관측 장애", INITIALIZING: "준비 중",
  FIRE: "화재", SMOKE: "연기", UNKNOWN: "확인 안 됨",
  NO_REACHABLE_EXIT: "출구까지 경로 없음", ORIGIN_BLOCKED: "출발 지점 차단",
  ACTIVE_ALARM: "경보로 차단", REQUIRED_OBSERVATION_UNKNOWN: "필수 감지 미확인", NOT_TRAVERSABLE: "통행 불가",
};

function names(building: Building | null, display: BuildingDisplay | null): Map<string, string> {
  const map = new Map<string, string>(Object.entries(WORDS));
  if (display === null) return map;
  for (const [id, label] of Object.entries(display.zone_labels)) map.set(id, label);
  for (const [id, label] of Object.entries(display.node_labels)) map.set(id, label);
  for (const [id, label] of Object.entries(display.exit_labels)) map.set(id, label);
  for (const [id, source] of Object.entries(display.sources)) map.set(id, source.label);
  for (const [id, sign] of Object.entries(display.signs)) map.set(id, sign.label);
  for (const edge of building?.edges ?? []) {
    const from = display.node_labels[edge.from_node_id];
    const to = display.node_labels[edge.to_node_id];
    if (from !== undefined && to !== undefined) map.set(edge.edge_id, `${from} ↔ ${to} 통로`);
  }
  return map;
}

/** 하이픈으로 이은 ID(CAM-F2-CORR-W)와 대문자 상태값(EMERGENCY, NO_REACHABLE_EXIT). */
const TOKEN = /[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z][A-Z_]{3,}/g;

const JOSA: Record<string, [string, string]> = {
  과: ["과", "와"], 와: ["과", "와"], 은: ["은", "는"], 는: ["은", "는"], 을: ["을", "를"], 를: ["을", "를"],
  이: ["이", "가"], 가: ["이", "가"], 으로: ["으로", "로"], 로: ["으로", "로"],
};

/** 이름으로 바꾸면 받침이 달라진다("F2-D-R201과" → "2층 201호 입구와"). 한글로 끝나는 이름에만 맞춘다. */
function withJosa(label: string, josa: string): string {
  const code = label.charCodeAt(label.length - 1) - 0xac00;
  if (code < 0 || code > 11171) return label + josa;
  const final = code % 28;
  const [closed, open] = JOSA[josa];
  // "로"는 받침이 없거나 ㄹ받침일 때 쓴다.
  return label + (final === 0 || (closed === "으로" && final === 8) ? open : closed);
}

export function readableText(text: string, building: Building | null, display: BuildingDisplay | null): string {
  const map = names(building, display);
  return text
    // "이/가"는 "이며" 같은 어미와 헷갈리므로 뒤가 띄어쓰기일 때만 조사로 본다.
    .replace(new RegExp(`(${TOKEN.source})(으로|과|와|은|는|을|를|로|[이가](?=\\s))?`, "g"), (whole, token: string, josa?: string) => {
      const label = map.get(token);
      return label === undefined ? whole : josa === undefined ? label : withJosa(label, josa);
    })
    // "F2층" → "2층", "F3 3층" → "3층". 모델이 층 ID를 층 이름 앞에 붙여 쓰는 버릇이 있다.
    .replace(/F(\d)\s*(?:\1)?층/g, "$1층");
}

const FACT_KIND: Record<string, string> = {
  cause: "경보 원인", "blocked-node": "차단 지점", "blocked-edge": "차단 통로", route: "경로", source: "감지 상태", sign: "유도등",
};

/** 근거 참조("cause:CAM-F2-CORR-W:FIRE")를 "경보 원인 · 2층 좌측 계단 A 앞 CAM · 화재"로. */
export function readableFact(ref: string, building: Building | null, display: BuildingDisplay | null): string {
  if (ref === "mode") return "제어 상태";
  const [kind, ...rest] = ref.split(":");
  const map = names(building, display);
  return [FACT_KIND[kind] ?? kind, ...rest.map((part) => map.get(part) ?? part)].join(" · ");
}
