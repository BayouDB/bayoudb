import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthCard } from "@/components/auth-card";
import { getSession } from "@/lib/auth/session";
import { signupEnabled } from "@/lib/auth/onboarding";
import { SignupForm } from "./signup-form";

export default async function SignupPage() {
  if (await getSession()) redirect("/users");
  return (
    <AuthCard
      title="Create your organization"
      description={
        signupEnabled()
          ? "Create your account and invite your team to a private metrics workspace."
          : "Ask your organization administrator for an invitation to join."
      }
    >
      {signupEnabled() && <SignupForm />}
      <p className="mt-4 text-center text-xs text-muted-foreground">
        Already have an account?{" "}
        <Link className="text-primary-text hover:underline" href="/login">
          Sign in
        </Link>
      </p>
    </AuthCard>
  );
}
