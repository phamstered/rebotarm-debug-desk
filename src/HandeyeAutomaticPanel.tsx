import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useHandeyeInvoke } from "./handeyeTaskLogic";
import type { ConnectionProfile } from "./types";
import type { HandeyeBoard, HandeyeContext, HandeyeResult, HandeyeDataset } from "./handeyeLogic";
import { handeyeSource } from "./handeyeLogic";

type Prepared = { run_id: string; path: string; joints: number[]; corners: number; rms_px: number; image_png: string; plan: { training_count: number; validation_count: number } };
type Props = { seedDataset?: HandeyeDataset; profile: ConnectionProfile; context: HandeyeContext; board: HandeyeBoard; connected: boolean; active: boolean; disabled: boolean; onBusy(reason: string): void; onMessage(message: string, error?: boolean): void };
export function HandeyeAutomaticPanel({ profile, context, board, connected, active, disabled, onBusy, onMessage, seedDataset }: Props) {
  const source=JSON.stringify([handeyeSource(profile),context,board,connected,active]);
  const call=useHandeyeInvoke(source);
  const [prepared,setPrepared]=useState<Prepared|null>(null),[armed,setArmed]=useState(false),[running,setRunning]=useState(false),[result,setResult]=useState<HandeyeResult|null>(null),[consumed,setConsumed]=useState(false);
  const id=useRef(""); const generation=useRef(0);const lock=useRef(false);
  const callbacks=useRef({onBusy,onMessage});callbacks.current={onBusy,onMessage};
  useEffect(()=>{generation.current++;setPrepared(null);setResult(null);setArmed(false);setConsumed(false);return()=>{generation.current++;};},[source]);
  async function prepare(){
    if(lock.current)return;lock.current=true;const epoch=generation.current;callbacks.current.onBusy("保存标定起点并生成候选");
    setPrepared(null);setResult(null);setArmed(false);setConsumed(false);
    try{const p=await call<Prepared>("handeye_auto_prepare",{profile,context,board,seedDataset});if(epoch!==generation.current)return;setPrepared(p);callbacks.current.onMessage(`标定起点已保存：${p.path}；生成 ${p.plan.training_count} 个训练、${p.plan.validation_count} 个独立复验姿态，尚未运动。`);}
    catch(e){if(epoch===generation.current)callbacks.current.onMessage(String(e),true);}
    finally{lock.current=false;callbacks.current.onBusy("");}
  }
  async function start(){
    if(lock.current||!prepared||!armed||consumed)return;setConsumed(true);lock.current=true;const epoch=generation.current;id.current=crypto.randomUUID();setRunning(true);setArmed(false);callbacks.current.onBusy("自动标定：运动、停稳、采样与复验");
    try{const out=await call<{path:string;result:HandeyeResult}>("handeye_auto_run",{operationId:id.current,runId:prepared.run_id,profile,confirmation:"ARMED"});if(epoch!==generation.current)return;setResult(out.result);callbacks.current.onMessage(`${out.result.validated?"自动标定独立复验通过":"自动采样完成，独立复验未通过"}；报告：${out.path}/report.html`,!out.result.validated);}
    catch(e){if(epoch===generation.current)callbacks.current.onMessage(`${String(e)}；已采数据保存在 ${prepared.path}，请查看报告。`,true);}
    finally{lock.current=false;id.current="";setRunning(false);callbacks.current.onBusy("");}
  }
  async function cancel(){if(!id.current)return;try{await invoke("native_local_task_cancel",{operationId:id.current});callbacks.current.onMessage("已请求取消自动标定，等待当前运动停止；不会开始下一段。");}catch(e){callbacks.current.onMessage(String(e),true);}}
  return <section className="handeye-auto-panel" aria-label="自动手眼标定">
    <h2>自动标定 · POS_VEL 六轴</h2>
    <p>以当前可见整板姿态为起点，筛选多方向旋转候选，逐段规划、停稳采样并独立复验。没有相机安装 TF 时，导入的同相机手动样本仅用作视野预测初值，不写入生产外参。需要先启动 POS_VEL Trajectory，速度上限不超过 0.2 rad/s。</p>
    <div className="handeye-actions"><button type="button" disabled={!connected||!active||disabled||running} onClick={()=>void prepare()}>保存起点并生成姿态</button>
      {prepared&&<button type="button" onClick={()=>void invoke("handeye_auto_open_report",{runId:prepared.run_id}).catch(e=>callbacks.current.onMessage(String(e),true))}>打开执行报告</button>}
    </div>
    {prepared&&<><p>起点 [{prepared.joints.map(v=>v.toFixed(4)).join(", ")}] rad · {prepared.corners} 个角点 · RMS {prepared.rms_px.toFixed(3)} px</p>
      <details><summary>查看起点图像与数据目录</summary><img src={`data:image/png;base64,${prepared.image_png}`} alt="自动标定起点的标定板检测" style={{maxWidth:"100%"}}/><p className="handeye-auto-path">{prepared.path}</p></details>
      <p>{prepared.plan.training_count} 个训练 / {prepared.plan.validation_count} 个独立复验。候选仅预测视野，执行仍需通过 MoveIt 碰撞规划；夹爪不下发目标。</p>
      <label><input type="checkbox" checked={armed} disabled={disabled||running||consumed} onChange={e=>setArmed(e.target.checked)}/>标定板固定、运动区域安全，允许 joint1–joint6 自动运动</label>
      <div className="handeye-actions"><button type="button" disabled={!connected||!active||disabled||!armed||running||consumed} onClick={()=>void start()}>开始自动标定</button><button type="button" disabled={!running} onClick={()=>void cancel()}>取消并保持</button></div></>}
    {result&&<p role="status">{result.validated?"独立复验通过":"独立复验未通过"} · 最大偏差 {(result.validation.translation_max_m*1000).toFixed(2)} mm / {result.validation.rotation_max_deg.toFixed(2)}° · 未应用生产外参</p>}
  </section>;
}
