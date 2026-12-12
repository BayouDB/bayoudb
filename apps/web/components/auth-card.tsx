import Link from "next/link";
import { Bayou, Wordmark } from "./bayou";

export function AuthCard({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <main className="auth-layout relative isolate grid min-h-dvh items-center">
      <Bayou className="auth-scene" />
      <section className="auth-content relative w-full max-w-[25rem]">
        <Link href="/login" className="mb-10 inline-flex rounded-md"><Wordmark /></Link>
        <h1 className="font-display text-[clamp(1.9rem,3vw,2.5rem)] leading-tight tracking-[-0.045em]">{title}</h1>
        <p className="mt-2 mb-7 text-[15px] leading-relaxed text-muted-foreground">{description}</p>
        {children}
      </section>
    </main>
  );
}
