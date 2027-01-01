import { NextResponse } from "next/server";
import { checkAdminPassword, createAdminSession } from "@/lib/auth";
import { clientIp } from "@/lib/client-ip";
import { createThrottle, tooManyAttempts } from "@/lib/throttle";

const throttle = createThrottle(5);

export async function POST(request: Request) {
  const ip = clientIp(request);
  const { password } = await request.json();

  const wait = throttle.hit(ip);
  if (wait) return tooManyAttempts(wait);

  if (typeof password !== "string" || !checkAdminPassword(password)) {
    return NextResponse.json({ error: "Invalid password" }, { status: 401 });
  }

  // Successful login clears the failure counter for this IP.
  throttle.clear(ip);

  const token = await createAdminSession();
  const response = NextResponse.json({ success: true });
  response.cookies.set("admin_session", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24,
  });

  return response;
}
