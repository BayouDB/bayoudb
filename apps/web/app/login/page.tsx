import { redirect } from "next/navigation";

import { getSession } from "@/lib/auth/session";
import { LoginForm } from "./login-form";

export default async function LoginPage() {
  if (await getSession()) redirect("/");
  return (
    <main>
      <h1>Sign in to BayouDB</h1>
      <LoginForm />
    </main>
  );
}
