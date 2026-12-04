import {act,renderHook} from '@testing-library/react';
import {expect,it,vi} from 'vitest';
import {useControlDiagnostics} from './controlDiagnosticsLogic';
import {defaultProfile,type ArmModeStatus} from './types';
import {readTerminal} from './terminalLogLogic';

it('drops a late process query after changing robot and does not query the new Manager',async()=>{
 let done!:(s:ArmModeStatus)=>void;
 const process=vi.fn(()=>new Promise<ArmModeStatus>(resolve=>done=resolve)),manager=vi.fn();
 const hook=renderHook(({profile})=>useControlDiagnostics(profile,true,[],process,manager),{initialProps:{profile:defaultProfile}});
 const after=(await readTerminal(0)).latest;
 let pending!:Promise<void>;act(()=>{pending=hook.result.current.check();});
 hook.rerender({profile:{...defaultProfile,host:'another-robot'}});
 await act(async()=>{done({teleopRunning:true,trajectoryRunning:false,teachingRunning:false} as ArmModeStatus);await pending;});
 expect((await readTerminal(after)).entries).toHaveLength(0);
 expect(manager).not.toHaveBeenCalled();expect(hook.result.current.checking).toBe(false);
});
