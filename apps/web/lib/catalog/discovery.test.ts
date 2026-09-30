import { expect, test } from "bun:test";
import type { UserPrincipal } from "../db/access-control";
import type { Database } from "../db/client";
import type { ControlPermission } from "../auth/authorization";
import { discoverSamplesUsing } from "./discovery";

const request={mode:"groups",paths:[],search:"",groupBy:""};
function principal(permissions: ControlPermission[]): UserPrincipal {
  return { tenantId: "default", kind:"user",subject:"operator",name:"Operator",email:"test@example.com",passwordChangeRequired:false,roles:[{id:"role",name:"Role",systemKey:null,permissions,namespaceAccess:{kind:"all"}}]};
}
test("sample permissions are independent and lack of permission fails before any database read",async()=>{
  let reads=0;
  const database={select:()=>{reads++;return {from:()=>({where:()=>Promise.resolve([{id:"allowed-scope"}])})};}} as unknown as Database;
  const scopes:unknown[]=[];
  const execute=async (access:unknown)=>{scopes.push(access);return {groups:[],examples:[],nextCursor:null};};
  await expect(discoverSamplesUsing(database,principal(["descriptors:read"]),null,execute)).rejects.toThrow("Permission required");
  expect(reads).toBe(0);
  await discoverSamplesUsing(database,principal(["descriptor_samples:read"]),request,execute);
  expect(scopes.at(-1)).toEqual({descriptorIds:["allowed-scope"],unmatchedId:null}); expect(reads).toBe(1);
  await discoverSamplesUsing(database,principal(["unmatched_samples:read"]),request,execute);
  expect(scopes.at(-1)).toEqual({descriptorIds:[],unmatchedId:"allowed-scope"}); expect(reads).toBe(2);
  await expect(discoverSamplesUsing(database,principal(["unmatched_samples:read"]),{...request,descriptorIds:["untrusted"]},execute)).rejects.toThrow("Request validation failed"); expect(reads).toBe(2);
});

test("a requested descriptor is authorized before narrowing discovery and cannot include unmatched samples", async () => {
  const allowed = "00000000-0000-4000-8000-000000000001";
  const database = { select: () => ({ from: () => ({ where: () => Promise.resolve([{ id: allowed }]) }) }) } as unknown as Database;
  const scopes: unknown[] = [];
  const execute = async (access: unknown) => { scopes.push(access); return { groups: [], examples: [], nextCursor: null }; };
  await discoverSamplesUsing(database, principal(["descriptor_samples:read", "unmatched_samples:read"]), { ...request, descriptorId: allowed }, execute);
  expect(scopes).toEqual([{ descriptorIds: [allowed], unmatchedId: null }]);
  await expect(discoverSamplesUsing(database, principal(["descriptor_samples:read"]), { ...request, descriptorId: "00000000-0000-4000-8000-000000000002" }, execute)).rejects.toThrow("Descriptor");
  await expect(discoverSamplesUsing(database, principal(["unmatched_samples:read"]), { ...request, descriptorId: allowed }, execute)).rejects.toThrow("Descriptor");
  expect(scopes).toHaveLength(1);
});
