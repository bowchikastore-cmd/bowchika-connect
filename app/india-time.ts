// Wall times in the India store are independent of browser and Worker timezone.
export function scheduleInput(value:Date|string|null){
  if(!value)return "";
  const d=new Date(value);
  if(!Number.isFinite(d.getTime()))return "";
  return new Date(d.getTime()+330*60000).toISOString().slice(0,16);
}

export function parseSchedule(value:string){
  if(!value)return null;
  const date=new Date(value+":00+05:30");
  return scheduleInput(date)===value ? date : new Date(NaN);
}

// Stable SSR text, including across runtimes with different ICU versions.
export function indiaTime(value:Date|string|null,dayOnly=false){
  const raw=scheduleInput(value);
  if(!raw)return "—";
  const [date,time]=raw.split("T");
  return date.split("-").reverse().join("/")+(dayOnly?"":" · "+time+" IST");
}
