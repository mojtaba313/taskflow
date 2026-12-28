import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";

export async function POST(req: Request) {
    try {
        const { name, email, password, otp } = await req.json();

        if (!name || !email || !password) {
            return NextResponse.json({ error: "All fields are required" }, { status: 400 });
        }

        if (password.length < 6) {
            return NextResponse.json({ error: "Password must be at least 6 characters" }, { status: 400 });
        }

        if (!otp) {
            return NextResponse.json({ error: "Verification code is required" }, { status: 400 });
        }

        const trimmedEmail = email.trim().toLowerCase();

        // Verify OTP
        const verification = await prisma.verificationCode.findUnique({
            where: { email: trimmedEmail },
        });

        if (!verification || verification.code !== otp) {
            return NextResponse.json({ error: "Invalid verification code" }, { status: 400 });
        }

        if (verification.expiresAt < new Date()) {
            return NextResponse.json({ error: "Verification code expired. Please request a new one." }, { status: 400 });
        }

        const existing = await prisma.user.findUnique({ where: { email: trimmedEmail } });
        if (existing) {
            return NextResponse.json({ error: "Email already registered" }, { status: 400 });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const PALETTE = ["#6366f1", "#8b5cf6", "#ec4899", "#f43f5e", "#f59e0b", "#10b981", "#06b6d4", "#3b82f6", "#84cc16", "#f97316"];
        const color = PALETTE[Math.floor(Math.random() * PALETTE.length)];

        // Create user with verified email
        const user = await prisma.user.create({
            data: { name, email: trimmedEmail, password: hashedPassword, emailVerified: true, color },
        });

        // Clean up verification code
        await prisma.verificationCode.delete({ where: { email: trimmedEmail } }).catch(() => {});

        return NextResponse.json({ id: user.id, name: user.name, email: user.email }, { status: 201 });
    } catch (error) {
        console.error("Signup error:", error);
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
}
