"use client";
import { useState } from "react";
import { Building2 } from "lucide-react";
import { api } from "./api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function OrganizationSwitcher({
  organizations,
  activeId,
}: {
  organizations: { id: string; name: string }[];
  activeId: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  async function switchTo(organizationId: string, destination = "/") {
    setPending(true);
    setError(undefined);
    try {
      await api("/api/control/organizations/switch", {
        method: "POST",
        body: JSON.stringify({ organizationId }),
      });
      // Discard all tenant caches and editor state with a fresh document.
      window.location.assign(destination);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not switch organization",
      );
      setPending(false);
    }
  }
  function picker() {
    return (
      <div className="grid min-w-0 gap-2">
        <Field>
          <FieldLabel
            htmlFor={switcherOpen ? "organization-mobile" : "organization"}
          >
            Organization
          </FieldLabel>
          <Select
            items={organizations.map((org) => ({
              value: org.id,
              label: org.name,
            }))}
            value={activeId}
            disabled={pending}
            onValueChange={(value) => {
              if (value && value !== activeId) void switchTo(value);
            }}
          >
            <SelectTrigger
              id={switcherOpen ? "organization-mobile" : "organization"}
              className="w-full min-w-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {organizations.map((org) => (
                <SelectItem key={org.id} value={org.id}>
                  {org.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Button
          variant="ghost"
          size="xs"
          disabled={pending}
          onClick={() => {
            setSwitcherOpen(false);
            setCreating(true);
            setError(undefined);
          }}
        >
          Create organization
        </Button>
      </div>
    );
  }
  return (
    <>
      <div className="px-2 py-1 max-[900px]:hidden">
        {!switcherOpen && picker()}
      </div>
      <Button
        className="min-[901px]:hidden"
        variant="ghost"
        size="icon"
        aria-label="Choose organization"
        onClick={() => setSwitcherOpen(true)}
      >
        <Building2 />
      </Button>
      <Dialog open={switcherOpen} onOpenChange={setSwitcherOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Choose organization</DialogTitle>
            <DialogDescription>
              Switch between your workspaces.
            </DialogDescription>
          </DialogHeader>
          {switcherOpen && picker()}
        </DialogContent>
      </Dialog>
      {error && !creating && (
        <p role="alert" className="break-words px-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={creating}
        onOpenChange={(open) => {
          if (!pending) setCreating(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create organization</DialogTitle>
            <DialogDescription>
              You will be the administrator of a new, separate workspace.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-3"
            onSubmit={async (event) => {
              event.preventDefault();
              if (pending) return;
              setPending(true);
              setError(undefined);
              try {
                const org = await api<{ id: string }>(
                  "/api/control/organizations",
                  { method: "POST", body: JSON.stringify({ name, slug }) },
                );
                await switchTo(org.id, "/users");
              } catch (cause) {
                setError(
                  cause instanceof Error
                    ? cause.message
                    : "Could not create organization",
                );
                setPending(false);
              }
            }}
          >
            <Field>
              <FieldLabel htmlFor="organization-name">
                Organization name
              </FieldLabel>
              <Input
                id="organization-name"
                required
                maxLength={80}
                disabled={pending}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (!slugEdited)
                    setSlug(
                      event.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, "-")
                        .replace(/^-|-$/g, "")
                        .slice(0, 63),
                    );
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="organization-slug">
                Organization slug
              </FieldLabel>
              <Input
                id="organization-slug"
                required
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                maxLength={63}
                disabled={pending}
                value={slug}
                onChange={(event) => {
                  setSlugEdited(true);
                  setSlug(event.target.value);
                }}
              />
            </Field>
            {error && (
              <Alert variant="danger" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setCreating(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? "Creating…" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
