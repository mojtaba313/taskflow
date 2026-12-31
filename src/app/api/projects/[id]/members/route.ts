import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sendNotification, sendTemplatedEmail } from "@/lib/notifications";
import { platformInviteEmail } from "@/lib/email-templates";
import crypto from "crypto";
import { getProjectAccess, hasPermission, normalizeRole, filterGrantablePermissions, ADMIN_DEFAULT_PERMISSIONS } from "@/lib/permissions";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;

    const project = await prisma.project.findFirst({ where: { slug: id } });
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const access = await getProjectAccess(project.id, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });

    const [members, pendingInvites, supervisions] = await Promise.all([
        prisma.projectMember.findMany({
            where: { projectId: project.id },
            include: {
                user: { select: { id: true, name: true, email: true, avatar: true, color: true } },
            },
            orderBy: { createdAt: "asc" },
        }),
        prisma.projectInvite.findMany({
            where: { projectId: project.id, accepted: false },
            select: { id: true, email: true, role: true, createdAt: true },
            orderBy: { createdAt: "asc" },
        }),
        prisma.memberSupervision.findMany({
            where: { projectId: project.id },
            include: {
                admin: { select: { id: true, name: true, email: true, avatar: true, color: true } },
                member: { select: { id: true, name: true, email: true, avatar: true, color: true } },
            },
        }),
    ]);

    return NextResponse.json({ members, pendingInvites, supervisions });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const { email, role, permissions } = await req.json();

    if (!email?.trim()) return NextResponse.json({ error: "Email is required" }, { status: 400 });

    const project = await prisma.project.findFirst({ where: { slug: id } });
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const access = await getProjectAccess(project.id, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "manageMembers")) {
        return NextResponse.json({ error: "Not authorized to add members" }, { status: 403 });
    }

    // Validate requested role: only the owner can add admins or other owners
    const targetRole = role || "member";
    if (targetRole !== "member" && targetRole !== "admin" && targetRole !== "owner") {
        return NextResponse.json({ error: "Invalid role" }, { status: 400 });
    }
    if (targetRole !== "member" && access.role !== "owner") {
        return NextResponse.json({ error: "Only the owner can add admins or owners" }, { status: 403 });
    }
    const adminPermissions = permissions !== undefined
        ? filterGrantablePermissions(permissions)
        : ADMIN_DEFAULT_PERMISSIONS;

    // Find user by email
    const user = await prisma.user.findUnique({ where: { email: email.trim() } });

    // ============ USER EXISTS — Add directly ============
    if (user) {
        // Check if already a member
        const existing = await prisma.projectMember.findUnique({
            where: { projectId_userId: { projectId: project.id, userId: user.id } },
        });
        if (existing) return NextResponse.json({ error: "User is already a member" }, { status: 400 });

        const member = await prisma.projectMember.create({
            data: {
                projectId: project.id,
                userId: user.id,
                role: targetRole,
                ...(targetRole === "admin" && { permissions: adminPermissions }),
            },
            include: {
                user: { select: { id: true, name: true, email: true, avatar: true, color: true } },
            },
        });

        // Send notification through unified system (email + webhook + push)
        await sendNotification({
            userId: user.id,
            title: "Project Invitation",
            message: `You've been added to "${project.name}" by ${session.user.name}`,
            type: "project_invite",
            data: {
                projectId: project.id,
                slug: project.slug,
                projectName: project.name,
                invitedByName: session.user.name,
                role: targetRole,
            },
        });

        return NextResponse.json(member, { status: 201 });
    }

    // ============ USER NOT FOUND — Send invite email ============
    const trimmedEmail = email.trim().toLowerCase();

    // Check if invite already exists
    const existingInvite = await prisma.projectInvite.findUnique({
        where: { projectId_email: { projectId: project.id, email: trimmedEmail } },
    });

    if (existingInvite && !existingInvite.accepted) {
        return NextResponse.json({
            message: "Invitation already sent to this email",
            invited: true,
        }, { status: 200 });
    }

    // Generate invite token
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    await prisma.projectInvite.upsert({
        where: { projectId_email: { projectId: project.id, email: trimmedEmail } },
        update: { token, expiresAt, accepted: false, role: targetRole },
        create: {
            projectId: project.id,
            email: trimmedEmail,
            role: targetRole,
            token,
            expiresAt,
        },
    });

    // Send invitation email to join the platform
    const appUrl = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
    const signupUrl = `${appUrl}/signup?invite=${token}&email=${encodeURIComponent(trimmedEmail)}`;

    const emailContent = platformInviteEmail({
        email: trimmedEmail,
        projectName: project.name,
        invitedByName: session.user.name || "A team member",
        role: targetRole,
        signupUrl,
    });

    try {
        await sendTemplatedEmail(trimmedEmail, emailContent);
    } catch (err) {
        console.error("[Invite Email Error]", err);
    }

    return NextResponse.json({
        message: `User not found. Invitation email sent to ${trimmedEmail}`,
        invited: true,
        email: trimmedEmail,
    }, { status: 200 });
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const { userId, role, permissions, supervisorIds } = await req.json();

    if (!userId) return NextResponse.json({ error: "User ID required" }, { status: 400 });

    const project = await prisma.project.findFirst({ where: { slug: id } });
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const access = await getProjectAccess(project.id, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });

    const target = await prisma.projectMember.findUnique({
        where: { projectId_userId: { projectId: project.id, userId } },
    });
    if (!target) return NextResponse.json({ error: "Member not found" }, { status: 404 });

    // ---- Change role (owner only) ----
    if (role !== undefined) {
        if (access.role !== "owner") {
            return NextResponse.json({ error: "Only the owner can change roles" }, { status: 403 });
        }
        if (userId === project.ownerId) {
            return NextResponse.json({ error: "Cannot change the project owner's role" }, { status: 400 });
        }
        if (role !== "owner" && role !== "admin" && role !== "member") {
            return NextResponse.json({ error: "Invalid role" }, { status: 400 });
        }

        await prisma.projectMember.update({
            where: { id: target.id },
            data: {
                role,
                permissions: role === "admin" ? ADMIN_DEFAULT_PERMISSIONS : [],
            },
        });

        if (role === "admin") {
            // Admins are not supervised
            await prisma.memberSupervision.deleteMany({
                where: { projectId: project.id, memberId: userId },
            });
        } else if (role === "owner") {
            // Owners neither supervise nor are supervised
            await prisma.memberSupervision.deleteMany({
                where: { projectId: project.id, OR: [{ adminId: userId }, { memberId: userId }] },
            });
        } else {
            // Demoted admin no longer supervises anyone
            await prisma.memberSupervision.deleteMany({
                where: { projectId: project.id, adminId: userId },
            });
        }
    }

    // ---- Change an admin's permissions (owner only) ----
    if (permissions !== undefined) {
        if (access.role !== "owner") {
            return NextResponse.json({ error: "Only the owner can change permissions" }, { status: 403 });
        }
        if (!Array.isArray(permissions)) {
            return NextResponse.json({ error: "permissions must be an array" }, { status: 400 });
        }
        const targetRole = normalizeRole(role ?? target.role);
        if (targetRole !== "admin") {
            return NextResponse.json({ error: "Only admins have permissions" }, { status: 400 });
        }

        await prisma.projectMember.update({
            where: { id: target.id },
            data: { permissions: filterGrantablePermissions(permissions) },
        });
    }

    // ---- Assign a member to admins (owner only) ----
    if (supervisorIds !== undefined) {
        if (access.role !== "owner") {
            return NextResponse.json({ error: "Only the owner can assign members to admins" }, { status: 403 });
        }
        if (!Array.isArray(supervisorIds)) {
            return NextResponse.json({ error: "supervisorIds must be an array" }, { status: 400 });
        }

        const targetRole = normalizeRole(role ?? target.role);
        if (targetRole !== "member") {
            return NextResponse.json({ error: "Only members can be assigned to admins" }, { status: 400 });
        }

        const uniqueIds = Array.from(new Set(supervisorIds.filter((v: unknown): v is string => typeof v === "string" && v !== userId)));

        // Admins assigned to a member must be project admins or the owner
        const validMembers = await prisma.projectMember.findMany({
            where: { projectId: project.id, userId: { in: uniqueIds }, role: { in: ["admin", "owner"] } },
            select: { userId: true },
        });
        const validIds = new Set(validMembers.map(m => m.userId));
        const allowedIds = uniqueIds.filter(v => validIds.has(v) || v === project.ownerId);

        await prisma.$transaction([
            prisma.memberSupervision.deleteMany({
                where: { projectId: project.id, memberId: userId },
            }),
            ...(allowedIds.length > 0
                ? [prisma.memberSupervision.createMany({
                    data: allowedIds.map(adminId => ({
                        projectId: project.id,
                        adminId,
                        memberId: userId,
                    })),
                })]
                : []),
        ]);
    }

    return NextResponse.json({ success: true });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const { searchParams } = new URL(req.url);
    const userId = searchParams.get("userId");
    const inviteId = searchParams.get("inviteId");

    const project = await prisma.project.findFirst({ where: { slug: id } });
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const access = await getProjectAccess(project.id, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "manageMembers")) {
        return NextResponse.json({ error: "Not authorized" }, { status: 403 });
    }

    // Cancel a pending invite
    if (inviteId) {
        await prisma.projectInvite.deleteMany({
            where: { id: inviteId, projectId: project.id },
        });
        return NextResponse.json({ success: true });
    }

    if (!userId) return NextResponse.json({ error: "User ID or Invite ID required" }, { status: 400 });

    if (userId === project.ownerId || userId === session.user.id) {
        return NextResponse.json({ error: "Cannot remove the project owner" }, { status: 400 });
    }

    const target = await prisma.projectMember.findUnique({
        where: { projectId_userId: { projectId: project.id, userId } },
    });
    if (!target) return NextResponse.json({ error: "Member not found" }, { status: 404 });
    if (target.role === "owner") {
        return NextResponse.json({ error: "Cannot remove a project owner" }, { status: 400 });
    }

    if (access.role === "admin") {
        if (target.role !== "member") {
            return NextResponse.json({ error: "Admins can only remove members" }, { status: 403 });
        }
        if (!access.supervisedMemberIds.includes(userId)) {
            return NextResponse.json({ error: "You can only remove members assigned to you" }, { status: 403 });
        }
    }

    await prisma.$transaction([
        prisma.memberSupervision.deleteMany({
            where: { projectId: project.id, OR: [{ adminId: userId }, { memberId: userId }] },
        }),
        prisma.projectMember.deleteMany({
            where: { projectId: project.id, userId },
        }),
    ]);

    return NextResponse.json({ success: true });
}
