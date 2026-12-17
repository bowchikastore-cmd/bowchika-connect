import type {ReactNode} from "react";
import type { WhatsAppTemplateRequirements } from "./whatsapp-shared";

export function MessagePreview({content,resolve,image,alt,variant="card"}:{
  content?:WhatsAppTemplateRequirements;
  resolve:(key:string)=>string|undefined;
  image?:string;
  alt?:string;
  variant?:"card"|"conversation";
}){
  function chip(key:string,fallback:string){
    const value=resolve(key);
    return <mark className={value?"mapped":""}>{value||fallback}</mark>;
  }
  function format(value: string, area: string, bold=true): ReactNode[] {
    return value
      .split(bold?/(\*[^*\n]+\*|\{\{\s*[A-Za-z0-9_]+\s*\}\})/g:/(\{\{\s*[A-Za-z0-9_]+\s*\}\})/g)
      .map((part, i) => {
        const token = part.match(/^\{\{\s*(\w+)\s*\}\}$/);
        if (token)
          return (
            <span key={i}>
              {chip(
                area + "." + token[1],
                variant==="conversation"?area.split(".")[0]+" "+token[1]:"{{" + area.replaceAll(".", "_") + "_" + token[1] + "}}",
              )}
            </span>
          );
        return bold && part.startsWith("*") && part.endsWith("*") && part.length > 2 ? (
          <strong key={i}>{format(part.slice(1, -1),area,false)}</strong>
        ) : (
          part
        );
      });
  }
  return (
    <aside className={`wa-preview${variant==="conversation"?" wa-preview-conversation":""}`} aria-label="WhatsApp preview">
      {variant==="card" && <div className="wa-title">
        <b aria-hidden="true">B</b>
        <strong>Bowchika</strong>
        <span>WhatsApp preview</span>
      </div>}
      {content ? (
        <div className="wa-bubble" aria-live="polite">
          {content.header?.format === "IMAGE" && (
            image?.startsWith("https://") ? <img src={image} alt={alt || "WhatsApp header"} referrerPolicy="no-referrer" style={{width:"100%",maxHeight:220,objectFit:"contain",borderRadius:8}}/> : <div className="wa-photo">{chip("image", "Header image")}</div>
          )}
          {content.header?.format === "TEXT" && (
            <strong>{format(content.header.text, "header")}</strong>
          )}
          <div>{format(content.bodyText, "body")}</div>
          {content.footerText && <small>{content.footerText}</small>}
          {content.previewButtons.map((button, index) => (
            <div key={index} className="wa-action">
              {button.type === "URL" ? "↗ " : ""}
              {button.label}
              {button.url.includes("{{") && (
                <small>{format(button.url, "button." + index)}</small>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div className="wa-empty">
          Choose an approved template to preview your message.
        </div>
      )}
    </aside>
  );
}

