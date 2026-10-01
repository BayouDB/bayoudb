import Image from "next/image";
import Link from "next/link";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";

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
    <main className="grid min-h-dvh place-items-center p-4">
      <Card className="w-full max-w-md [--card-spacing:--spacing(5)]">
        <CardHeader className="gap-2">
          <Link
            href="/login"
            className="flex items-center gap-2 text-sm font-semibold"
          >
            <Image
              src="/brand/bayoudb-gator.png"
              alt=""
              width={32}
              height={32}
              className="size-8 object-contain [image-rendering:pixelated]"
            />
            BayouDB
          </Link>
          <h1 className="text-base font-semibold">{title}</h1>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </main>
  );
}
