import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { GeminiCameraCard } from "./GeminiCameraCard";
import { defaultProfile } from "./types";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const ready = {ok:true,usbPresent:true,rgbReady:true,depthReady:true,tfReady:true,resolution:"1280 × 800",message:"正常"};
beforeEach(() => vi.mocked(invoke).mockReset());
describe("manual Gemini camera actions", () => {
  it("does not poll and separates checking from startup", async () => {
    const report=vi.fn();vi.mocked(invoke).mockResolvedValue(ready);
    render(<GeminiCameraCard profile={defaultProfile} connected onReport={report}/>);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("检查 Gemini 305 状态"));
    await waitFor(()=>expect(report).toHaveBeenCalled());
    expect(invoke).toHaveBeenLastCalledWith("gemini_camera_action",{profile:defaultProfile,action:"check"});
    fireEvent.click(screen.getByText("启动 Gemini 305 / 补齐 TF"));
    await waitFor(()=>expect(invoke).toHaveBeenLastCalledWith("gemini_camera_action",{profile:defaultProfile,action:"start"}));
  });
  it("passes the selected profile only on explicit startup", async () => {
    vi.mocked(invoke).mockResolvedValue(ready);
    render(<GeminiCameraCard profile={defaultProfile} connected />);
    const choice = screen.getByRole("combobox", {name: "启动分辨率"});
    expect((choice as HTMLSelectElement).value).toBe("start");
    fireEvent.change(choice, {target:{value:"start_full"}});
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("启动 Gemini 305 / 补齐 TF"));
    await waitFor(()=>expect(invoke).toHaveBeenLastCalledWith("gemini_camera_action",{profile:defaultProfile,action:"start_full"}));
  });
  it("coalesces a double click and reports the retained full profile separately from startup", async () => {
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValue(new Promise(r => { resolve = r; }));
    const report = vi.fn();
    render(<GeminiCameraCard profile={defaultProfile} connected onReport={report}/>);
    const start = screen.getByText("启动 Gemini 305 / 补齐 TF");
    fireEvent.click(start);
    fireEvent.click(start);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ ...ready, message: "已保留现有腕部相机，未切换档位" }));
    expect(screen.getByRole("combobox", {name: "启动分辨率"})).toHaveValue("start");
    expect(screen.getByText("全幅 · 1280 × 800", {selector: "strong"})).toBeInTheDocument();
    expect(report).toHaveBeenCalledWith(expect.stringMatching(/未切换档位.*实测档位 全幅 · 1280 × 800/), false);
  });
  it("does not label a missing RGB frame with the requested or cached resolution", async () => {
    vi.mocked(invoke).mockResolvedValue({ ...ready, ok: false, rgbReady: false });
    render(<GeminiCameraCard profile={defaultProfile} connected />);
    fireEvent.click(screen.getByText("检查 Gemini 305 状态"));
    expect(await screen.findByText("待确认", {selector: "strong"})).toBeInTheDocument();
  });
  it("discards a previous connection result and logs missing TF", async () => {
    let resolve!: (value:unknown)=>void;vi.mocked(invoke).mockReturnValue(new Promise(r=>{resolve=r;}));
    const report=vi.fn();const view=render(<GeminiCameraCard profile={defaultProfile} connected onReport={report}/>);
    fireEvent.click(screen.getByText("检查 Gemini 305 状态"));
    view.rerender(<GeminiCameraCard profile={{...defaultProfile,host:"other"}} connected onReport={report}/>);
    await act(async()=>resolve(ready));expect(report).not.toHaveBeenCalled();
    vi.mocked(invoke).mockResolvedValue({...ready,ok:false,tfReady:false,message:"缺少 base_link"});
    fireEvent.click(screen.getByText("检查 Gemini 305 状态"));
    await waitFor(()=>expect(report).toHaveBeenCalledWith(expect.stringContaining("TF 缺失"),true));
  });
});
