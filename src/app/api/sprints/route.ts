import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getProjectAccess, hasPermission } from "@/lib/permissions";

export async function GET(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId");
    if (!projectId) return NextResponse.json({ error: "projectId required" }, { status: 400 });

    const access = await getProjectAccess(projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });

    const sprints = await prisma.sprint.findMany({
        where: { projectId },
        include: { _count: { select: { tasks: true } } },
        orderBy: { startDate: "asc" },
    });

    return NextResponse.json(sprints);
}

export async function POST(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { projectId, name, goal, description, startDate, endDate } = await req.json();
    if (!projectId || !name?.trim() || !startDate || !endDate) {
        return NextResponse.json({ error: "projectId, name, startDate, endDate required" }, { status: 400 });
    }

    const access = await getProjectAccess(projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "editProject")) {
        return NextResponse.json({ error: "Not authorized to manage sprints" }, { status: 403 });
    }

    const sprint = await prisma.sprint.create({
        data: {
            projectId,
            name: name.trim(),
            goal: goal?.trim() || null,
            description: description?.trim() || null,
            startDate: new Date(startDate),
            endDate: new Date(endDate),
        },
        include: { _count: { select: { tasks: true } } },
    });

    return NextResponse.json(sprint, { status: 201 });
}

export async function PUT(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id, name, goal, description, startDate, endDate } = await req.json();
    if (!id) return NextResponse.json({ error: "Sprint ID required" }, { status: 400 });

    const sprint = await prisma.sprint.findUnique({ where: { id }, select: { projectId: true } });
    if (!sprint) return NextResponse.json({ error: "Sprint not found" }, { status: 404 });

    const access = await getProjectAccess(sprint.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "editProject")) {
        return NextResponse.json({ error: "Not authorized to manage sprints" }, { status: 403 });
    }

    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name.trim();
    if (goal !== undefined) updateData.goal = goal?.trim() || null;
    if (description !== undefined) updateData.description = description?.trim() || null;
    if (startDate !== undefined) updateData.startDate = new Date(startDate);
    if (endDate !== undefined) updateData.endDate = new Date(endDate);

    const updated = await prisma.sprint.update({
        where: { id },
        data: updateData,
        include: { _count: { select: { tasks: true } } },
    });

    return NextResponse.json(updated);
}

export async function DELETE(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id) return NextResponse.json({ error: "Sprint ID required" }, { status: 400 });

    const sprint = await prisma.sprint.findUnique({ where: { id }, select: { projectId: true } });
    if (!sprint) return NextResponse.json({ error: "Sprint not found" }, { status: 404 });

    const access = await getProjectAccess(sprint.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "editProject")) {
        return NextResponse.json({ error: "Not authorized to manage sprints" }, { status: 403 });
    }

    await prisma.sprint.delete({ where: { id } });
    return NextResponse.json({ success: true });
}
