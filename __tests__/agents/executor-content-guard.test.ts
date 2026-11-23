import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSelect = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());

vi.mock("@/db", () => ({ db: { select: mockSelect, update: mockUpdate } }));

import { deferUntilDayHasContent } from "@/lib/agents/executor";
import type { AIQueue } from "@/db/schema";

const TODAY = "2026-11-23";

function item(actionType: string, date: string): AIQueue {
  return { id: "queue-1", actionType, promptContext: { date } } as unknown as AIQueue;
}

function ideasResult(rows: Array<{ id: string }>) {
  mockSelect.mockReturnValue({
    from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }),
  });
}

describe("deferUntilDayHasContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockReturnValue({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) });
  });

  it("defers today's archive_day when the day has no published ideas yet", async () => {
    ideasResult([]);
    expect(await deferUntilDayHasContent(item("archive_day", TODAY), TODAY)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledOnce();
  });

  it("defers today's memory_reflect for the same reason", async () => {
    ideasResult([]);
    expect(await deferUntilDayHasContent(item("memory_reflect", TODAY), TODAY)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledOnce();
  });

  it("runs normally once at least one idea exists", async () => {
    ideasResult([{ id: "idea-1" }]);
    expect(await deferUntilDayHasContent(item("archive_day", TODAY), TODAY)).toBe(false);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("does not defer a past day — an empty past day is genuinely empty", async () => {
    expect(await deferUntilDayHasContent(item("archive_day", "2026-11-20"), TODAY)).toBe(false);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
