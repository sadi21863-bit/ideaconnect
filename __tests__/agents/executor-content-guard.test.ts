import { beforeEach, describe, expect, it, vi } from "vitest";

const mockSelect = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockExecute = vi.hoisted(() => vi.fn());

vi.mock("@/db", () => ({ db: { select: mockSelect, update: mockUpdate, execute: mockExecute } }));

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
    mockExecute.mockResolvedValue([]);
    mockUpdate.mockReturnValue({ set: () => ({ where: vi.fn().mockResolvedValue(undefined) }) });
  });

  it("defers even a past day while its content items are still in flight", async () => {
    mockExecute.mockResolvedValue([{ active: 1 }]);
    expect(await deferUntilDayHasContent(item("archive_day", "2026-12-10"), TODAY)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledOnce();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("defers memory_reflect while comments for the day are pending", async () => {
    mockExecute.mockResolvedValue([{ active: 1 }]);
    expect(await deferUntilDayHasContent(item("memory_reflect", "2026-12-16"), TODAY)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledOnce();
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
