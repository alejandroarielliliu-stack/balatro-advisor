/** Browser-wide exclusive ownership. No unsafe localStorage lease fallback. */
const LOCK_NAME='balatro-advisor-confirmed-writer-v1';
const CHANNEL_NAME='balatro-advisor-writer-v1';
type LockSignal={type:'takeover-request'|'lock-stolen';from:string};

export class WriterLock {
  owned=false;
  waiting=false;
  private releaseCurrent:(()=>void)|null=null;
  private pending:AbortController|null=null;
  private stealTimer:ReturnType<typeof setTimeout>|null=null;
  private generation=0;
  private automatic=true;
  private readonly tabId=typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private readonly channel:BroadcastChannel|null;
  constructor(private changed:()=>void) {
    let channel:BroadcastChannel|null=null;
    if(typeof BroadcastChannel==='function'){
      try{
        channel=new BroadcastChannel(CHANNEL_NAME);
        channel.addEventListener('message',event=>this.onSignal(event.data));
      }catch{channel=null;}
    }
    this.channel=channel;
  }
  get supported(){return typeof navigator.locks?.request==='function';}
  private broadcast(signal:LockSignal){
    try{this.channel?.postMessage(signal);}catch{/* Ignore closed/blocked broadcast channels. */}
  }
  private onSignal(data:unknown){
    if(!data||typeof data!=='object')return;
    const signal=data as Partial<LockSignal>;
    if(signal.from===this.tabId)return;
    if(signal.type==='takeover-request'||signal.type==='lock-stolen'){
      if(this.owned||this.waiting)this.suspend();
    }
  }
  private clearStealTimer(){
    if(this.stealTimer!==null){clearTimeout(this.stealTimer);this.stealTimer=null;}
  }
  acquire(wait=false){
    if(wait)this.automatic=true;
    if(!this.automatic || !this.supported || this.owned || this.waiting)return;
    const generation=++this.generation;
    this.waiting=true;this.pending=new AbortController();this.changed();
    void navigator.locks.request(LOCK_NAME,{mode:'exclusive',ifAvailable:true},async lock=>{
      if(generation!==this.generation)return;
      this.clearStealTimer();
      this.waiting=false;this.pending=null;
      if(!lock){
        // Another tab currently holds the lock: automatically hand control over to this active tab.
        this.takeOver();
        return;
      }
      await new Promise<void>(resolve=>{
        this.releaseCurrent=resolve;
        this.owned=true;this.changed();
      });
      if(generation===this.generation){this.owned=false;this.releaseCurrent=null;this.changed();}
    }).catch(()=>{if(generation===this.generation){this.clearStealTimer();this.waiting=false;this.pending=null;this.releaseCurrent=null;this.owned=false;this.changed();}});
  }
  /** Cooperative transfer: asks any previous writer tab to yield cleanly via BroadcastChannel,
   * falling back to Web Locks `steal: true` if that tab is frozen/unresponsive. */
  private takeOver(){
    if(!this.automatic || !this.supported || this.owned || this.waiting)return;
    const generation=++this.generation;
    this.waiting=true;this.pending=new AbortController();this.changed();
    this.broadcast({type:'takeover-request',from:this.tabId});
    this.clearStealTimer();
    this.stealTimer=setTimeout(()=>{
      this.stealTimer=null;
      if(generation!==this.generation||this.owned||!this.waiting)return;
      this.steal();
    },250);
    void navigator.locks.request(LOCK_NAME,{mode:'exclusive',signal:this.pending.signal},async lock=>{
      if(generation!==this.generation)return;
      this.clearStealTimer();
      this.waiting=false;this.pending=null;
      if(!lock){this.changed();return;}
      await new Promise<void>(resolve=>{
        this.releaseCurrent=resolve;
        this.owned=true;this.changed();
      });
      if(generation===this.generation){this.owned=false;this.releaseCurrent=null;this.changed();}
    }).catch(()=>{if(generation===this.generation){this.clearStealTimer();this.waiting=false;this.pending=null;this.releaseCurrent=null;this.owned=false;this.changed();}});
  }
  private steal(){
    if(!this.supported||this.owned)return;
    const generation=++this.generation;
    this.pending?.abort();this.pending=null;
    this.waiting=true;this.changed();
    void navigator.locks.request(LOCK_NAME,{mode:'exclusive',steal:true},async lock=>{
      if(generation!==this.generation)return;
      this.waiting=false;
      if(!lock){this.changed();return;}
      this.broadcast({type:'lock-stolen',from:this.tabId});
      await new Promise<void>(resolve=>{
        this.releaseCurrent=resolve;
        this.owned=true;this.changed();
      });
      if(generation===this.generation){this.owned=false;this.releaseCurrent=null;this.changed();}
    }).catch(()=>{if(generation===this.generation){this.waiting=false;this.releaseCurrent=null;this.owned=false;this.changed();}});
  }
  suspend(){this.clearStealTimer();this.generation++;this.owned=false;this.pending?.abort();this.pending=null;this.waiting=false;this.releaseCurrent?.();this.releaseCurrent=null;this.changed();}
  /** Explicit release or cancellation should survive automatic retries on focus. */
  release(){this.automatic=false;this.suspend();}
  assert(){if(!this.owned)throw new Error('Esta pestaña no tiene el control de escritura.');}
}
