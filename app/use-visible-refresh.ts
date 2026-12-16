import {useEffect} from "react";
import {useRevalidator} from "react-router";

// Keep active views current without polling history, hidden tabs or busy routes.
export function useVisibleRefresh(enabled:boolean,interval=20000){
  const {state,revalidate}=useRevalidator();
  useEffect(()=>{
    if(!enabled||state!=="idle")return;
    const refresh=()=>{if(document.visibilityState==="visible")void revalidate();};
    const id=window.setInterval(refresh,interval);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{
      window.clearInterval(id);
      document.removeEventListener("visibilitychange",refresh);
    };
  },[enabled,state,revalidate,interval]);
}
