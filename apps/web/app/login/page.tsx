import { redirect } from "next/navigation";

import { getSession } from "@/lib/auth/session";
import { LoginForm } from "./login-form";

export default async function LoginPage() {
  if (await getSession()) redirect("/");
  return (
    <main className="auth">
      <div className="auth-card">
        <span className="rail-brand" style={{ height: "auto", padding: 0, border: 0 }}>
          <span className="glyph" aria-hidden="true">B</span>
          <strong>BayouDB</strong>
        </span>
        <h1>Sign in to BayouDB</h1>
        <p className="lede">Single-tenant administrator control plane.</p>
        <LoginForm />
      </div>
    </main>
  );
}
