import { AuthCard } from "@/components/auth-card";
import { JoinForm } from "./join-form";

export default function JoinPage() {
  return (
    <AuthCard
      title="Join your team"
      description="Accept your invitation to an organization on BayouDB."
    >
      <JoinForm />
    </AuthCard>
  );
}
