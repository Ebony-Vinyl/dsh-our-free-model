import{r as m,j as e,b as o,t as s,a,B as b,d as I,a8 as O,a9 as S,aa as f,W as A}from"./app.js";import{u as H,a as p,c as N,H as y,q as L,N as d,f as C,R as v,T as w,g as F,h as k,i as D}from"./index-CclG5W0q.js";import"./index-CpH9mWOB.js";import"./radio-B7pzxJOf.js";import"./audio-lines-DLGCTjV9.js";const M=`Third-party notices for the standalone local development package

The original OFM and channel-pack licenses are included separately.
The complete license of the bundled Node executable is in runtime/LICENSE.

React 19.1.1, React DOM 19.1.1 and Scheduler 0.26.0
Source: https://github.com/facebook/react/tree/v19.1.1

MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

--------------------------------------------------------------------------
undici 8.12.2
Source: https://github.com/nodejs/undici/tree/v8.12.2

MIT License

Copyright (c) Matteo Collina and Undici contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;function z(U){const n=H(),[i,T]=m.useState("engines"),[x,u]=m.useState(!1),[c,t]=m.useState(),j=p(n.module("hardware-catalog-downloads")?"/catalog":null),h=p(n.module("hardware-catalog-downloads")?"/model-location":null),g=N(n.capability("llm.tuning"))==="available",r=p(i==="logs"&&n.module("llm")?"/llm/logs":null),R=["engines","licenses","network","data","logs"];return e.jsxs(e.Fragment,{children:[e.jsx(y,{page:"settings"}),e.jsx("div",{className:"lh-tabs",role:"group","aria-label":s("lh.nav.settings"),children:R.map(l=>e.jsx(o,{variant:"ghost","aria-pressed":i===l,onClick:()=>T(l),children:s(`lh.settings.${l}`)},l))}),i==="engines"&&e.jsxs(e.Fragment,{children:[e.jsx(L,{}),g&&e.jsxs(a,{className:"lh-card",children:[e.jsx("h2",{children:"llama.cpp"}),e.jsxs("div",{className:"lh-actions",children:[e.jsx(o,{variant:"outline",disabled:!!n.pending,onClick:()=>t({path:"/llm/verify",body:{},label:s("lh.action.verify")}),children:s("lh.action.verify")}),e.jsx(o,{variant:"outline",disabled:!!n.pending,onClick:()=>t({path:"/llm/stop",body:{},label:s("lh.action.stop")}),children:s("lh.action.stop")}),j.data?.engines.filter(l=>l.family==="llama.cpp"&&l.trusted&&l.executableTrustReady&&l.release).map(l=>e.jsxs(o,{variant:"outline",onClick:()=>t({path:"/llm/install",body:{version:l.release,backend:l.backends[0],os:l.platforms[0],arch:l.arch},label:`${s("lh.action.install")} ${l.displayName}`}),children:[s("lh.action.install")," ",l.displayName]},l.id))]})]}),e.jsxs(a,{className:"lh-card",children:[e.jsx("h2",{children:s("lh.settings.versions")}),e.jsx("p",{children:s("lh.settings.noRollback")})]}),e.jsxs(a,{className:"lh-card",children:[e.jsx("h2",{children:s("lh.settings.modules")}),e.jsx("div",{className:"lh-badges",children:n.status?.modules.map(l=>e.jsx(b,{children:e.jsx("bdi",{children:l.id})},l.id))}),!n.status?.modules.length&&e.jsx("p",{children:s("lh.state.noModule")})]})]}),i==="licenses"&&e.jsxs(e.Fragment,{children:[e.jsxs(a,{className:"lh-card",children:[e.jsxs("h2",{children:[e.jsx(I,{size:18})," ",s("lh.settings.licenses")]}),e.jsx("p",{className:"lh-help",children:s("lh.models.fitHelp")}),e.jsx(d,{children:s("lh.models.commercialUnknown")}),e.jsx("div",{className:"lh-table-scroll",children:e.jsxs("table",{children:[e.jsx("thead",{children:e.jsxs("tr",{children:[e.jsx("th",{children:s("lh.settings.engines")}),e.jsx("th",{children:s("lh.models.codeLicense")}),e.jsx("th",{children:s("lh.models.weightLicense")}),e.jsx("th",{children:s("lh.models.commercial")})]})}),e.jsx("tbody",{children:n.status?.engines.map(l=>e.jsxs("tr",{children:[e.jsx("th",{children:l.descriptor.displayName}),e.jsx("td",{children:l.descriptor.codeLicense}),e.jsx("td",{children:"—"}),e.jsx("td",{children:s("lh.models.commercialUnknown")})]},l.descriptor.id))})]})}),e.jsxs("a",{href:"#local-studio-notices",onClick:l=>{l.preventDefault(),u(!0)},children:[s("lh.settings.notices")," ",e.jsx(O,{size:13})]})]}),e.jsx(d,{warning:!0,children:s("lh.voice.nvidiaNotice")})]}),i==="network"&&e.jsxs(a,{className:"lh-card",children:[e.jsxs("h2",{children:[e.jsx(S,{size:18})," ",s("lh.settings.network")]}),e.jsx("p",{children:s("lh.settings.networkHelp")}),e.jsx("dl",{className:"lh-facts",children:e.jsxs("div",{children:[e.jsx("dt",{children:"Local Studio UI"}),e.jsx("dd",{children:"same-origin /api/management/local-hub"})]})}),e.jsx(d,{children:s("lh.state.unavailable")}),e.jsx(d,{warning:!0,children:s("lh.voice.nvidiaNotice")})]}),i==="data"&&e.jsxs(a,{className:"lh-card",children:[e.jsxs("h2",{children:[e.jsx(f,{size:18})," ",s("lh.settings.data")]}),e.jsxs("p",{children:[h.data?.location.label??"—"," · ",C(h.data?.location.availableBytes)]}),e.jsx("p",{children:s("lh.models.locationHelp")}),h.data?.location.changeSupported&&N(n.capability("local-hub/downloads"))==="available"?e.jsx(o,{onClick:()=>t({path:"/model-location",body:{},label:s("lh.models.location")}),children:s("lh.models.location")}):e.jsx(d,{children:s("lh.state.unavailable")})]}),i==="logs"&&e.jsxs(a,{className:"lh-card",children:[e.jsxs("div",{className:"lh-section-title",children:[e.jsx("h2",{children:s("lh.settings.logs")}),e.jsx(o,{size:"sm",variant:"outline",onClick:r.reload,disabled:!n.module("llm"),children:s("lh.action.retry")})]}),e.jsx("p",{className:"lh-help",children:s("lh.settings.logsHelp")}),e.jsx(v,{resource:r,missing:!n.module("llm")}),!r.data?.records.length&&e.jsx("p",{children:s("lh.settings.noLogs")}),e.jsx("div",{className:"lh-log-tail",children:r.data?.records.slice(-100).map((l,E)=>e.jsxs("p",{children:[e.jsx(w,{at:l.at})," ",e.jsx("bdi",{children:e.jsx("code",{children:l.code})})]},l.cursor??E))})]}),x&&e.jsx(A,{title:s("lh.settings.notices"),onClose:()=>u(!1),children:e.jsx("div",{id:"local-studio-notices",className:"lh-dialog-body",children:e.jsx("pre",{className:"lh-notices-text",children:M})})}),c&&e.jsx(F,{title:c.label,onClose:()=>t(void 0),busy:!!n.pending,onConfirm:()=>{n.run(c.path,async l=>k(await D(c.path,c.body,l),l),l=>{n.addJob(l),t(void 0)})},children:e.jsx("p",{children:s("lh.models.stagesHelp")})})]})}export{z as default};
