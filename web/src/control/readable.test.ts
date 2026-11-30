import { describe, expect, it } from "vitest";
import type { Building, BuildingDisplay } from "@contracts";
import rawBuilding from "@space/wfi-v1.json";
import rawDisplay from "@space/wfi-display-v1.json";
import { readableFact, readableText } from "./readable";

const building = rawBuilding as Building;
const display = rawDisplay as unknown as BuildingDisplay;

describe("AI 설명을 사람이 읽는 이름으로", () => {
  it("실제로 나온 설명 문장에서 내부 ID와 영어 상태값이 남지 않는다", () => {
    const text = "제어 모드는 EMERGENCY이며, CAM-F2-CORR-W에서 감지된 화재와 다수 센서에서 감지된 연기(SMK-F2-CORR-E, SMK-F2-CORR-N, SMK-F2-CORR-W, SMK-F2-VOID)가 활성 원인입니다. F2층 동쪽, 북쪽, 서쪽 복도 및 관련 노드들이 차단되었으며, F2-D-R201과 F2-D-SERVER는 계산된 출구 경로가 없습니다.";
    const shown = readableText(text, building, display);
    expect(shown).toContain("제어 모드는 화재 대응이며");
    expect(shown).toContain(`${display.sources["CAM-F2-CORR-W"].label}에서 감지된 화재`);
    expect(shown).toContain("2층 동쪽");
    expect(shown).toContain(`${display.node_labels["F2-D-R201"]}와 ${display.node_labels["F2-D-SERVER"]}는`);
    expect(shown).not.toMatch(/[A-Z]{2,}-[A-Z0-9]|EMERGENCY|F2층/);
  });

  it("통로 ID는 양 끝 지점 이름으로, 이름표가 없는 ID는 그대로 둔다", () => {
    const edge = building.edges[0];
    expect(readableText(`${edge.edge_id}가 차단`, building, display))
      .toBe(`${display.node_labels[edge.from_node_id]} ↔ ${display.node_labels[edge.to_node_id]} 통로가 차단`);
    expect(readableText("ZZ-UNKNOWN-9 확인", building, display)).toBe("ZZ-UNKNOWN-9 확인");
    expect(readableText("F3 3층 R307실, NO_REACHABLE_EXIT", building, display)).toBe("3층 R307실, 출구까지 경로 없음");
    expect(readableText("CAM-F2-CORR-W", building, null)).toBe("CAM-F2-CORR-W");
  });

  it("이름으로 바꾼 뒤 조사를 받침에 맞춘다", () => {
    const stair = display.node_labels["F2-S-A"]; // "…계단 A"처럼 한글로 끝나지 않으면 그대로 둔다
    expect(readableText("F2-D-R201을 지나 F2-D-R201으로", building, display))
      .toBe(`${display.node_labels["F2-D-R201"]}를 지나 ${display.node_labels["F2-D-R201"]}로`);
    expect(readableText("EXIT-N이 열림", building, display)).toBe(`${display.exit_labels["EXIT-N"]}가 열림`);
    expect(readableText("EMERGENCY이며", building, display)).toBe("화재 대응이며");
    expect(readableText("F2-S-A은", building, display)).toBe(`${stair}은`);
  });

  it("근거 참조를 종류와 이름으로 보여 준다", () => {
    expect(readableFact("mode", building, display)).toBe("제어 상태");
    expect(readableFact("cause:CAM-F2-CORR-W:FIRE", building, display)).toBe(`경보 원인 · ${display.sources["CAM-F2-CORR-W"].label} · 화재`);
    expect(readableFact("blocked-node:F2-J-E1", building, display)).toBe(`차단 지점 · ${display.node_labels["F2-J-E1"]}`);
    expect(readableFact("route:F2-D-R201", building, display)).toBe(`경로 · ${display.node_labels["F2-D-R201"]}`);
  });
});
