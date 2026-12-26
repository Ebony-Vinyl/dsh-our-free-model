import{r as c,c0 as K,k as e,t,m as M,T as k,l as L,a4 as T,c9 as D,c2 as H,a_ as J}from"./workbench-C9-8gKuM.js";import{W as z}from"./workbench-dialog-BfeD-5ch.js";const U=["models","chat","vision","tts","asr"],q=["bash","powershell","python","env"],F={models:"/models",chat:"/chat/completions",vision:"/chat/completions",tts:"/audio/speech",asr:"/audio/transcriptions"},l=n=>"'"+n.replaceAll("'",`'"'"'`)+"'",g=n=>"'"+n.replaceAll("'","''")+"'",y="<OFM_INLINE_IMAGE>";function N(n,s){if(n==="tts")return{model:s,input:t("access.say"),response_format:"wav"};const r=n==="vision"?[{type:"text",text:t("studio.imageSamplePrompt")},{type:"image_url",image_url:{url:"data:image/png;base64,"+y}}]:t("access.chatPrompt");return{model:s,messages:[{role:"user",content:r}]}}function G(n,s,r,p,E){const v=n+F[s],u=JSON.stringify(N(s,r)),h=JSON.stringify(r);if(p==="env")return(E==="powershell"?['$env:OFM_API_KEY = "REPLACE_WITH_YOUR_OFM_API_KEY"',"$env:OPENAI_API_KEY = $env:OFM_API_KEY","$env:OPENAI_BASE_URL = "+g(n),"$env:OFM_MODEL_ID = "+g(r)]:["export OFM_API_KEY='REPLACE_WITH_YOUR_OFM_API_KEY'",'export OPENAI_API_KEY="$OFM_API_KEY"',"export OPENAI_BASE_URL="+l(n),"export OFM_MODEL_ID="+l(r)]).join(`
`);if(p==="python"){const o=`import os
from openai import OpenAI

client = OpenAI(base_url=`+JSON.stringify(n)+`, api_key=os.environ["OFM_API_KEY"])
`;if(s==="models")return o+`for model in client.models.list():
    print(model.id)`;if(s==="tts")return o+`with client.audio.speech.with_streaming_response.create(
    model=`+h+", input="+JSON.stringify(t("access.say"))+`, voice="alloy", response_format="wav"
) as response:
    response.stream_to_file("speech.wav")`;if(s==="asr")return o+`with open("sample.wav", "rb") as audio:
    result = client.audio.transcriptions.create(model=`+h+`, file=audio)
    print(result.text)`;const d=JSON.stringify(N(s,r).messages,null,4);return o+(s==="vision"?`
from base64 import b64encode
with open("sample.png", "rb") as image:
    image_b64 = b64encode(image.read()).decode("ascii")
`:"")+`
result = client.chat.completions.create(
    model=`+h+`,
    messages=`+d.replace(y+'"','" + image_b64')+`
)
print(result.choices[0].message.content)`}if(p==="bash"){const o="curl -fsS "+l(v)+' -H "Authorization: Bearer $OFM_API_KEY"';if(s==="models")return o;if(s==="asr")return o+" -F 'file=@sample.wav;type=audio/wav' --form-string "+l("model="+r);if(s==="vision"){const[d,f]=u.split(y);return`image_b64=$(base64 < sample.png | tr -d '\\r\\n')
printf '%s\\n' `+l(d)+'"$image_b64"'+l(f)+" | "+o+" --json @-"}return o+" --json "+l(u)+(s==="tts"?" -o speech.wav":"")}const m="curl.exe -fsS "+g(v)+' -H "Authorization: Bearer $env:OFM_API_KEY"';if(s==="models")return m;if(s==="asr")return m+" -F 'file=@sample.wav;type=audio/wav' --form-string "+g("model="+r);const O=s==="vision"?`
$image = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path (Get-Location) 'sample.png')))
$body = $body.Replace('`+y+"', $image)":"";return"$body = "+g(u)+O+`
$request = [IO.Path]::GetTempFileName()
try {
  [IO.File]::WriteAllText($request, $body)
  `+m+' --json ("@" + $request)'+(s==="tts"?" -o speech.wav":"")+`
} finally {
  Remove-Item -LiteralPath $request
}`}function W({value:n,onChange:s}){return e.jsxs("label",{className:"c10-field",children:[t("access.shell"),e.jsxs("span",{className:"c10-select",children:[e.jsxs("select",{value:n,onChange:r=>s(r.target.value),children:[e.jsx("option",{value:"bash",children:"Bash"}),e.jsx("option",{value:"powershell",children:"PowerShell"})]}),e.jsx(J,{size:15,"aria-hidden":"true"})]})]})}function X({view:n,chatId:s,visionId:r,speechId:p,asrId:E,copy:v,onClose:u}){const[h,m]=c.useState(),{pending:O,error:o,run:d}=K(),f=()=>d("view",a=>H("/multimodal",void 0,a),m);c.useEffect(()=>{n||f()},[n,d]);const[x,$]=c.useState("chat"),[j,R]=c.useState("bash"),[I,C]=c.useState("bash"),[w,_]=c.useState(""),S=c.useRef(null),A=c.useRef(null),i=n??h,P={chat:s||i?.chatModels[0]?.id,vision:r||i?.chatModels.find(a=>a.vision===!0)?.id,tts:p||i?.speechModels[0]?.id,asr:E||i?.asrModels[0]?.id},Y=(x==="models"?P.chat:P[x])||"MODEL_ID",b=i&&G(i.gatewayBaseUrl,x,Y,j,I),B=async()=>{if(b)try{await v(b),_(t("access.copied"))}catch{A.current?.focus(),A.current?.select(),_(t("access.copyFailed"))}};return e.jsx(z,{title:t("access.heading"),onClose:()=>{S.current?.closest("dialog")?.close(),u()},children:e.jsxs("div",{className:"c10-access",ref:S,children:[O&&e.jsx("p",{role:"status",children:t("ui.loading")}),o&&e.jsxs("div",{children:[e.jsx("p",{className:"c10-error",role:"alert",children:o}),e.jsx(M,{variant:"outline",onClick:()=>{f()},children:t("action.retry")})]}),i&&e.jsxs(e.Fragment,{children:[e.jsxs("div",{className:"c10-access-address",children:[e.jsx(k,{size:20,"aria-hidden":"true"}),e.jsxs("div",{children:[e.jsx("span",{children:t("access.base")}),e.jsx("code",{children:i.gatewayBaseUrl})]}),i.mode==="demo"&&e.jsx(L,{tone:"warning",children:t("c10.demo")})]}),e.jsx("p",{children:t(i.mode==="demo"?"access.demoHint":"access.addressHint")}),!i.forwardEnabled&&e.jsx("p",{className:"c10-error",role:"status",children:t("studio.forwardOff")}),e.jsx("div",{className:"c10-access-routes",children:U.map(a=>e.jsxs("button",{type:"button","aria-pressed":a===x,onClick:()=>{$(a),_("")},children:[e.jsx("strong",{children:t("access.example."+a)}),e.jsxs("code",{children:[a==="models"?"GET":"POST"," /v1",F[a]]})]},a))}),e.jsx("div",{className:"c10-segments",role:"group","aria-label":t("access.format"),children:q.map(a=>e.jsx("button",{type:"button","aria-pressed":a===j,onClick:()=>{R(a),_("")},children:t("access.syntax."+a)},a))}),j==="env"&&e.jsx(W,{value:I,onChange:a=>{C(a),_("")}}),e.jsx("p",{children:t("access.keyHint")}),e.jsx("textarea",{ref:A,"aria-label":t("access.template"),className:"c10-access-code",readOnly:!0,spellCheck:!1,value:b,rows:j==="env"?5:9}),e.jsxs("div",{className:"c10-actions",children:[e.jsxs(M,{onClick:()=>{B()},children:[w===t("access.copied")?e.jsx(T,{size:16}):e.jsx(D,{size:16}),t("access.copy")]}),e.jsx("span",{role:"status",children:w})]})]})]})})}export{X as default};
