import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { useMotionReport } from "./MotionOutput";
import type { MotionTab } from "./appNavigationLogic";
import type { PositionMotionState } from "./positionMotionLogic";
import { MotionPage } from "./MotionPage";
import { Terminal } from "./Terminal";
import { terminalPublish } from "./terminalLogLogic";
import { defaultMotionLayout, MOTION_LAYOUT_KEY } from "./motionLayoutLogic";
const props={active:true,tab:"robot" as const,onTabChange:vi.fn(),controllersOpen:true,onToggleControllers:vi.fn(),controllers:<div>Controller operations</div>,readiness:null,robot:<div data-testid="scene">Retained scene</div>,positions:<input aria-label="Draft" defaultValue="retained"/>,groups:<div>Action timeline</div>};
beforeEach(()=>{localStorage.clear();vi.clearAllMocks();});
function Workspace({initialTab="robot",...rest}:Partial<React.ComponentProps<typeof MotionPage>> & {initialTab?:MotionTab}) {
 const [tab,setTab]=useState<MotionTab>(initialTab);
 return <MotionPage {...props} {...rest} tab={tab} onTabChange={setTab}/>;
}
const reportTab=()=>screen.getByRole("tab",{name:"执行报告"});
it("restores controller sizes and resets legacy report geometry without remounting the scene or changing tabs",async()=>{
 localStorage.setItem(MOTION_LAYOUT_KEY,JSON.stringify({controllersWidth:400,logHeight:320}));
 localStorage.setItem("robot-console-motion-report-open","true");
 const user=userEvent.setup(),view=render(<Workspace/>),scene=screen.getByTestId("scene");
 expect(screen.getByRole("separator",{name:"调整 Controllers 宽度"})).toHaveAttribute("aria-valuenow","400");
 expect(reportTab()).toHaveAttribute("aria-selected","false");
 expect(screen.queryByRole("separator",{name:"调整 Motion 报告高度"})).toBeNull();
 expect(screen.queryByRole("button",{name:/^执行报告 /})).toBeNull();
 await user.click(reportTab());expect(screen.getByRole("tabpanel",{name:"执行报告"})).toHaveTextContent("暂无动作组执行报告");
 view.rerender(<Workspace resetVersion={1}/>);
 expect(reportTab()).toHaveAttribute("aria-selected","true");
 expect(JSON.parse(localStorage.getItem(MOTION_LAYOUT_KEY)!)).toEqual(defaultMotionLayout);
 expect(screen.getByTestId("scene")).toBe(scene);
});
it("preserves scene and drafts across all peer tabs and never mounts a local log output",async()=>{
 const user=userEvent.setup();render(<Workspace urdf={<div>Model inspection</div>}/>);const scene=screen.getByTestId("scene"),draft=screen.getByLabelText("Draft");
 await user.click(screen.getByRole("tab",{name:"姿态库"}));await user.clear(draft);await user.type(draft,"edited");
 await user.click(screen.getByRole("tab",{name:"动作组"}));expect(screen.getByText("Action timeline")).toBeVisible();
 await user.click(reportTab());expect(scene).not.toBeVisible();expect(draft).not.toBeVisible();expect(screen.getByRole("button",{name:"查看 Motion 日志"})).toBeVisible();
 await user.click(screen.getByRole("tab",{name:"URDF"}));expect(screen.getByText("Model inspection")).toBeVisible();
 await user.click(screen.getByRole("tab",{name:"姿态库"}));expect(draft).toHaveValue("edited");
 await user.click(screen.getByRole("tab",{name:"Robot View"}));expect(screen.getByTestId("scene")).toBe(scene);expect(scene).toBeVisible();
 expect(screen.queryByRole("log")).toBeNull();
});
function ReportPublisher({state}:{state?:PositionMotionState}){const open=useMotionReport(state,null);return <button onClick={open}>查看执行报告</button>;}
const reportState:PositionMotionState={commandId:"group-1",label:"取放",phase:"succeeded",message:"Action 成功，已停稳",group:{id:"group",count:2,index:1,phase:"holding",elapsed:15}};
it("opens the report tab only on request, retains editor and snapshot, and clears reports on session reset",async()=>{
 const user=userEvent.setup(),view=render(<Workspace initialTab="groups" groups={<ReportPublisher/>}/>),editor=screen.getByRole("button",{name:"查看执行报告"});
 view.rerender(<Workspace initialTab="groups" groups={<ReportPublisher state={reportState}/>}/>);
 expect(reportTab()).toHaveAttribute("aria-selected","false");expect(screen.queryByRole("status",{name:"最近动作组执行结果"})).toBeNull();
 await user.click(editor);expect(reportTab()).toHaveAttribute("aria-selected","true");expect(screen.getByRole("status",{name:"最近动作组执行结果"})).toHaveTextContent("Action 成功，已停稳");
 await user.click(screen.getByRole("tab",{name:"动作组"}));expect(screen.getByRole("button",{name:"查看执行报告"})).toBe(editor);
 await user.click(editor);view.rerender(<Workspace active={false} groups={<ReportPublisher state={reportState}/>}/>);view.rerender(<Workspace groups={<ReportPublisher state={reportState}/>}/>);
 expect(screen.getByRole("status",{name:"最近动作组执行结果"})).toHaveTextContent("取放");
 view.rerender(<Workspace groups={<ReportPublisher key="new-session"/>}/>);
 expect(screen.queryByRole("status",{name:"最近动作组执行结果"})).toBeNull();expect(screen.getByText(/暂无动作组执行报告/)).toBeVisible();
});
it("keeps Terminal filters, scroll and incoming ROS logs independent of report navigation",async()=>{
 const user=userEvent.setup();terminalPublish({source:"moveit",message:"planner initial",level:"info"});
 const view=render(<><Workspace/><Terminal/></>);const log=screen.getByRole("log");await waitFor(()=>expect(log).toHaveTextContent("planner initial"));
 await user.selectOptions(screen.getByLabelText("日志来源"),"moveit");await user.type(screen.getByRole("searchbox"),"planner");fireEvent.wheel(log,{deltaY:-100});log.scrollTop=123;
 await user.click(reportTab());await user.click(screen.getByRole("tab",{name:"动作组"}));
 expect(screen.getByRole("searchbox")).toHaveValue("planner");expect(log.scrollTop).toBe(123);expect(screen.getByLabelText("跟随最新")).not.toBeChecked();
 view.rerender(<><Workspace active={false}/><Terminal/></>);terminalPublish({source:"moveit",message:"planner while hidden",level:"info"});await waitFor(()=>expect(log).toHaveTextContent("planner while hidden"));expect(screen.getAllByRole("log")).toHaveLength(1);
});
it("keeps reports accessible in compact focus mode and retains drafts when drawing is suspended",async()=>{
 const user=userEvent.setup(),view=render(<Workspace compact focusMode/>);
 await user.click(reportTab());expect(screen.getByText(/暂无动作组执行报告/)).toBeVisible();expect(screen.getByText("Controller operations")).not.toBeVisible();
 await user.click(screen.getByRole("tab",{name:"姿态库"}));view.rerender(<Workspace active={false} visible compact focusMode/>);expect(screen.getByLabelText("Draft")).toBeVisible();
 view.rerender(<Workspace active={false} visible={false} compact focusMode/>);expect(screen.getByLabelText("Draft")).not.toBeVisible();
});
