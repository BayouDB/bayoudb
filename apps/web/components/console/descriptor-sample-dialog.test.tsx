import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { DescriptorSampleDialog } from "./descriptor-sample-dialog";
import { renderWithClient } from "./test-utils";
const original = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = original; });

test("browsing is metadata only, filters on the server, and attaches only an explicit sample", async () => {
  const user = userEvent.setup(); const requests: Record<string,unknown>[] = []; const payloadReads: string[] = []; const added: string[][] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?:RequestInit) => {
    if (String(input).endsWith("discover")) {
      const request = JSON.parse(String(init?.body)); requests.push(request);
      return Response.json(request.mode === "groups" ? {groups:[{value:'"web"',entries:5000}],examples:[],nextCursor:"page-2"} : {groups:[],examples:[{kind:"descriptor",scopeId:"00000000-0000-4000-8000-000000000001",keyHash:"999",sourceName:"Descriptor sample",values:{appName:'"web"',eventName:'"rare.last"'},fields:["appName","eventName"],lastSeenAt:"2026-09-05T00:00:00Z",payloadBytes:60}],nextCursor:null});
    }
    payloadReads.push(String(input));
    return Response.json({payloadBase64:Buffer.from('{"appName":"web","eventName":"rare.last"}').toString("base64")});
  }) as unknown as typeof fetch;
  renderWithClient(<DescriptorSampleDialog initialTab="traffic" paths={["appName","eventName"]} canReadSamples onClose={()=>{}} onAdd={json=>{added.push(json);return true;}} />);
  expect(await screen.findByRole("button", {name:/appName = "web"/})).toBeTruthy();
  expect(payloadReads).toHaveLength(0); expect(added).toHaveLength(0);
  await user.click(screen.getByRole("button",{name:"Next"}));
  await waitFor(()=>expect(requests.at(-1)?.cursor).toBe("page-2"));
  fireEvent.change(screen.getByLabelText("Search retained JSON"), {target:{value:"rare.last"}});
  await waitFor(()=>expect(requests.at(-1)).toMatchObject({search:"rare.last",paths:["appName","eventName"]}));
  expect(requests.at(-1)?.cursor).toBeUndefined();
  await user.click(screen.getByRole("button",{name:/appName = "web"/}));
  expect(await screen.findByText(/eventName="rare.last"/)).toBeTruthy();
  expect(payloadReads).toHaveLength(0);
  await user.click(screen.getByRole("button",{name:"Add example"}));
  await waitFor(()=>expect(added).toHaveLength(1));
  expect(payloadReads).toEqual(["/api/control/descriptors/00000000-0000-4000-8000-000000000001/catalog/999"]);
  expect(screen.getByRole("button",{name:"Added"}).hasAttribute("disabled")).toBeTrue();
});

test("a failed search keeps retry available and denied sample access still allows paste without traffic reads", async () => {
  const user = userEvent.setup(); let calls=0;
  globalThis.fetch = mock(async () => { calls++; return Response.json({error:{message:"Permission required"}},{status:403}); }) as unknown as typeof fetch;
  renderWithClient(<DescriptorSampleDialog initialTab="traffic" paths={[]} canReadSamples onClose={()=>{}} onAdd={()=>true} />);
  await screen.findByText(/Sample search failed/);
  expect(screen.getByRole("button",{name:"Refresh"}).hasAttribute("disabled")).toBeFalse();
  await user.click(screen.getByRole("button",{name:"Refresh"})); await waitFor(()=>expect(calls).toBe(2));
  cleanup(); calls=0;
  renderWithClient(<DescriptorSampleDialog initialTab="json" paths={[]} canReadSamples={false} onClose={()=>{}} onAdd={()=>true} />);
  expect(screen.getByLabelText("Example JSON")).toBeTruthy();
  expect(screen.getByRole("button",{name:"Browse traffic"}).hasAttribute("disabled")).toBeTrue(); expect(calls).toBe(0);
});

test("closing discovery cancels a pending payload and prevents a late example attachment", async () => {
  const user=userEvent.setup(); let resolvePayload: ((response:Response)=>void) | undefined; let signal:AbortSignal | null | undefined; let additions=0;
  globalThis.fetch=mock(async (input:RequestInfo | URL, init?:RequestInit)=>{
    if(String(input).endsWith("discover")) {
      const request=JSON.parse(String(init?.body));
      return Response.json(request.mode==="groups" ? {groups:[{value:'"web"',entries:1}],examples:[],nextCursor:null} : {groups:[],examples:[{kind:"descriptor",scopeId:"00000000-0000-4000-8000-000000000001",keyHash:"1",sourceName:"Descriptor sample",fields:["appName"],values:{appName:'"web"'},lastSeenAt:"2026-09-05T00:00:00Z",payloadBytes:17}],nextCursor:null});
    }
    signal=init?.signal; return new Promise<Response>(resolve=>{resolvePayload=resolve;});
  }) as unknown as typeof fetch;
  const view=renderWithClient(<DescriptorSampleDialog initialTab="traffic" paths={["appName"]} canReadSamples onClose={()=>view.unmount()} onAdd={()=>{additions++;return true;}} />);
  await user.click(await screen.findByRole("button",{name:/appName = "web"/}));
  await user.click(await screen.findByRole("button",{name:"Add example"}));
  await waitFor(()=>expect(resolvePayload).toBeDefined());
  await user.click(screen.getByRole("button",{name:"Done"}));
  expect(signal?.aborted).toBeTrue();
  resolvePayload!(Response.json({payloadBase64:Buffer.from('{"appName":"web"}').toString("base64")}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  expect(additions).toBe(0);
});
