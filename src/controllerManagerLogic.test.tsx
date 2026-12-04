import { readTerminal } from "./terminalLogLogic";
import {act, render, renderHook, screen, waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {activationPlan,useControllerManager,type ManagedController,type ManagerSnapshot} from './controllerManagerLogic';
import {ControllerManagerPanel} from './ControllerManagerPanel';
import {defaultProfile} from './types';
const ipc=vi.hoisted(()=>({invoke:vi.fn(),native:false,listeners:new Set<()=>void>()}));
vi.mock('./nativeWorkspaceLogic',()=>({nativeDesktop:()=>ipc.native}));
vi.mock('@tauri-apps/api/event',()=>({listen:vi.fn(async(_:string,listener:()=>void)=>{ipc.listeners.add(listener);return()=>ipc.listeners.delete(listener);})}));
vi.mock('@tauri-apps/api/core',()=>({invoke:ipc.invoke,Channel:class{onmessage=()=>{};}}));
const row=(name:string,state='inactive',interfaces=['joint1/position']):ManagedController=>({name,state,typeName:'test/Controller',requiredInterfaces:interfaces,claimedInterfaces:state==='active'?interfaces:[],interfacesKnown:true});
const snapshot=(controllers=[row('new'),row('old','active')]):ManagerSnapshot=>({available:true,owned:true,manager:'/controller_manager',updateRate:100,controllers,hardware:[],fingerprint:'a'.repeat(64)});
beforeEach(()=>{ipc.native=false;ipc.listeners.clear();ipc.invoke.mockReset();ipc.invoke.mockResolvedValue(snapshot());});
describe('Controller management',()=>{
 it('uses actual interfaces to expose preemption and rejects conflicts within target',()=>{
  expect(activationPlan(snapshot(),['new'])).toEqual({activate:['new'],deactivate:['old'],error:''});
  expect(activationPlan(snapshot([row('new'),row('other')]),['new','other']).error).toContain('joint1/position');
  const unknown=row('unknown');unknown.interfacesKnown=false;
  expect(activationPlan(snapshot([unknown]),['unknown']).error).toContain('接口');
  expect(activationPlan(snapshot([row('state','inactive',[]),row('effort','inactive',['joint1/effort'])]),['state','effort']).error).toBe('');
 });
 it('never activates on connect and shows all load states',async()=>{
  ipc.invoke.mockResolvedValue(snapshot([row('not_loaded','unloaded'),row('configure_failed','unconfigured'),row('idle'),row('running','active')]));
  render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={<p>preset</p>}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
  await screen.findByText('not_loaded');expect(screen.getByText('未配置')).toBeVisible();
  expect(ipc.invoke.mock.calls.every(([command])=>command==='controller_manager_snapshot')).toBe(true);
 });
 it('requires confirmation of the exact conflicting controllers and retains operation history',async()=>{
  const user=userEvent.setup();
  ipc.invoke.mockImplementation(async(command)=>command==='controller_manager_manage'?{ok:true,message:'已核验',detail:''}:snapshot());
  render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={<p>preset</p>}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
  await screen.findByText('new');await user.click(screen.getByRole('button',{name:'启用'}));
  expect(screen.getByText('停用：old')).toBeVisible();expect(screen.getByRole('button',{name:'确认执行'})).toBeDisabled();
  await user.click(screen.getByRole('checkbox',{name:'已核对操作对象、现场支撑及运动区域'}));
  await user.click(screen.getByRole('button',{name:'确认执行'}));
  await waitFor(async()=>expect((await readTerminal(0)).entries.some(e=>e.source==='Controller'&&e.message==='已核验')).toBe(true));
  expect(ipc.invoke).toHaveBeenCalledWith('controller_manager_manage',expect.objectContaining({request:{action:'switch',activate:['new'],deactivate:['old'],expected:'a'.repeat(64)},confirmed:true}));
  await user.click(screen.getByRole('tab',{name:'模式预设'}));await user.click(screen.getByRole('tab',{name:'Controller 管理'}));expect(screen.queryByRole('button',{name:'查看日志'})).not.toBeInTheDocument();expect((await readTerminal(0)).entries.some(e=>e.message==='已核验')).toBe(true);
 });
 it('discards an old robot query after changing connection',async()=>{
  let resolve!:(s:ManagerSnapshot)=>void;
  ipc.invoke.mockImplementationOnce(()=>new Promise(r=>resolve=r));
  const view=render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
  view.rerender(<ControllerManagerPanel profile={{...defaultProfile,host:'another'}} connected={false} active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
  await act(async()=>resolve(snapshot()));
  expect(screen.queryByText('new')).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'启动并加载全部'})).toBeDisabled();
 });
 it('does not allow externally owned or active Manager to stop',async()=>{
  ipc.invoke.mockResolvedValue({...snapshot([row('idle')]),owned:false});
  render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
  await waitFor(()=>expect(screen.getByText('idle')).toBeVisible());expect(screen.getByRole('button',{name:'停止 Manager'})).toBeDisabled();
 });
});

it('blocks Manager mutations on native task ownership but keeps refresh available',async()=>{
 ipc.native=true;
 let task:unknown={id:1,command_id:'old',kind:'arm_mode',phase:'uncertain',window:'page-control',message:'unconfirmed'};
 ipc.invoke.mockImplementation(async(command)=>command==='native_task_snapshot'?task:snapshot());
 render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
 await screen.findByText('new');
 expect(ipc.invoke.mock.calls.some(([cmd,args])=>cmd==="terminal_append" && args.entries.some((e:{message:string})=>e.message.includes("已有共享控制任务尚未结束")))).toBe(true);
 expect(screen.getByRole('button',{name:'补加载 / 重试未配置项'})).toBeDisabled();
 expect(screen.getByRole('button',{name:'启用'})).toBeDisabled();
 expect(screen.getByRole('button',{name:'刷新'})).toBeEnabled();
 task=null;await act(async()=>ipc.listeners.forEach(listener=>listener()));
 await waitFor(()=>expect(screen.getByRole('button',{name:'补加载 / 重试未配置项'})).toBeEnabled());
 expect(ipc.invoke.mock.calls.some(([command])=>command==='controller_manager_manage')).toBe(false);
});

it('fails closed when the shared task query fails while Manager refresh still works',async()=>{
 ipc.native=true;
 ipc.invoke.mockImplementation(async(command)=>{if(command==='native_task_snapshot')throw new Error('unavailable');return snapshot();});
 render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
 await screen.findByText('new');expect(ipc.invoke.mock.calls.some(([cmd,args])=>cmd==='terminal_append' && args.entries.some((e:{message:string})=>e.message.includes('原生任务状态查询失败')))).toBe(true);
 expect(screen.getByRole('button',{name:'补加载 / 重试未配置项'})).toBeDisabled();
 expect(screen.getByRole('button',{name:'刷新'})).toBeEnabled();
});

afterEach(()=>vi.useRealTimers());
it('spaces background polls after completion and never changes manual refresh into a spinner',async()=>{
 vi.useFakeTimers();vi.setSystemTime(100000);
 let resolve!:(value:ManagerSnapshot)=>void;
 ipc.invoke.mockImplementation(()=>new Promise(done=>resolve=done));
 const view=renderHook(()=>useControllerManager(defaultProfile,true,true));
 expect(ipc.invoke).toHaveBeenCalledTimes(1);expect(view.result.current.refreshing).toBe(false);
 await act(async()=>vi.advanceTimersByTimeAsync(8000));
 expect(ipc.invoke).toHaveBeenCalledTimes(1);
 await act(async()=>resolve(snapshot()));
 expect(view.result.current.fresh).toBe(true);
 await act(async()=>vi.advanceTimersByTimeAsync(4999));expect(ipc.invoke).toHaveBeenCalledTimes(1);
 await act(async()=>vi.advanceTimersByTimeAsync(1));expect(ipc.invoke).toHaveBeenCalledTimes(2);
 expect(view.result.current.refreshing).toBe(false);expect(view.result.current.fresh).toBe(true);
 let manual!:Promise<unknown>;act(()=>{manual=view.result.current.refresh();});
 expect(view.result.current.refreshing).toBe(true);expect(ipc.invoke).toHaveBeenCalledTimes(2);
 await act(async()=>{resolve(snapshot());await manual;});
 expect(view.result.current.refreshing).toBe(false);view.unmount();
 await act(async()=>vi.advanceTimersByTimeAsync(10000));expect(ipc.invoke).toHaveBeenCalledTimes(2);
});
it('keeps start enabled during background reads with a fresh snapshot and explains an absent Manager',async()=>{
 const user=userEvent.setup();
 ipc.invoke.mockResolvedValue({...snapshot([]),available:false});
 render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null}/>);
  await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
  await act(async()=>{screen.getByRole("button",{name:"刷新"}).click();});
 await screen.findByText('Manager 未启动（检查时）');
 expect(screen.getByRole('button',{name:'启动并加载全部'})).toBeEnabled();
 expect(screen.getByRole('button',{name:'停止 Manager'})).toHaveAttribute('title','Manager 未启动，无需停止');
 expect(screen.getByRole('button',{name:'刷新'})).toBeEnabled();
 await user.click(screen.getByRole('button',{name:'启动并加载全部'}));
 expect(screen.getByRole('dialog')).toBeVisible();
 expect(ipc.invoke.mock.calls.some(([command])=>command==='controller_manager_manage')).toBe(false);
});

it('uses the supplied shared Manager observation without starting another query',async()=>{
 const refresh=vi.fn();
 const manager={snapshot:snapshot(),fresh:false,busy:false,refreshing:false,syncing:false,error:'',logs:[],refresh,execute:vi.fn()};
 render(<ControllerManagerPanel profile={defaultProfile} connected active disabledReason="" presets={null} manager={manager}/>);
 await act(async()=>{screen.getByRole("tab",{name:"Controller 管理"}).click();});
 expect(screen.getByText('Manager 在线（检查时）')).toBeVisible();
 expect(screen.getByRole('button',{name:'停止 Manager'})).toHaveAttribute('title','等待新鲜 Manager 状态');
 expect(screen.getByText('已加载 / 2')).toBeVisible();
 expect(ipc.invoke).not.toHaveBeenCalled();
});

it('manual mode does not query on mount, navigation, elapsed time or reconnect; concurrent clicks coalesce',async()=>{
 vi.useFakeTimers(); vi.setSystemTime(100000);
 let resolve!:(value:ManagerSnapshot)=>void;
 ipc.invoke.mockImplementation(()=>new Promise(done=>resolve=done));
 const view=renderHook(({active,connected})=>useControllerManager(defaultProfile,connected,active,false),{initialProps:{active:true,connected:true}});
 await act(async()=>vi.advanceTimersByTimeAsync(60000));
 view.rerender({active:false,connected:true});view.rerender({active:true,connected:false});view.rerender({active:true,connected:true});
 expect(ipc.invoke).not.toHaveBeenCalled();
 let first!:Promise<unknown>,second!:Promise<unknown>;
 act(()=>{first=view.result.current.refresh();second=view.result.current.refresh();});
 expect(ipc.invoke).toHaveBeenCalledTimes(1);
 await act(async()=>{resolve(snapshot());await Promise.all([first,second]);});
 expect(view.result.current.fresh).toBe(true);
 await act(async()=>vi.advanceTimersByTimeAsync(60000));
 expect(ipc.invoke).toHaveBeenCalledTimes(1);expect(view.result.current.fresh).toBe(false);
 expect(view.result.current.snapshot?.controllers).toHaveLength(2);
 view.unmount();
});
