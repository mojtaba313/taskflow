import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getProjectAccess, canManageTask } from "@/lib/permissions";

async function getTaskWithAccess(taskId: string, userId: string) {
    const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { id: true, createdBy: true, assignedTo: true, column: { select: { projectId: true } } },
    });
    if (!task) return { task: null, access: null };
    const access = await getProjectAccess(task.column.projectId, userId);
    return { task, access };
}

// GET - List time entries for a task
export async function GET(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const taskId = searchParams.get("taskId");

    if (!taskId) return NextResponse.json({ error: "taskId required" }, { status: 400 });

    const { task, access } = await getTaskWithAccess(taskId, session.user.id);
    if (!task || !access) return NextResponse.json({ error: "Not authorized" }, { status: 403 });

    // Fetch entries and active timer in parallel
    const [entries, activeTimer] = await Promise.all([
        prisma.timeEntry.findMany({
            where: { taskId },
            include: { user: { select: { id: true, name: true, email: true } } },
            orderBy: { startTime: "desc" },
        }),
        prisma.timeEntry.findFirst({
            where: { taskId, userId: session.user.id, endTime: null },
        }),
    ]);

    return NextResponse.json({ entries, activeTimer });
}

// POST - Start timer / Log manual entry
export async function POST(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const { taskId, action, note, duration } = body;

    if (!taskId) return NextResponse.json({ error: "taskId required" }, { status: 400 });

    const { task, access } = await getTaskWithAccess(taskId, session.user.id);
    if (!task || !access) return NextResponse.json({ error: "Not authorized" }, { status: 403 });

    // Only the assignee (or a manager in scope) can start/log time on a task.
    if (!canManageTask(access, task)) {
        return NextResponse.json({ error: "Only the assigned user can track time on this task" }, { status: 403 });
    }

    // START TIMER
    if (action === "start") {
        // Check if already running
        const existing = await prisma.timeEntry.findFirst({
            where: { taskId, userId: session.user.id, endTime: null },
        });
        if (existing) return NextResponse.json({ error: "Timer already running" }, { status: 400 });

        const entry = await prisma.timeEntry.create({
            data: { taskId, userId: session.user.id, note: note || null },
        });
        return NextResponse.json(entry);
    }

    // STOP TIMER
    if (action === "stop") {
        const running = await prisma.timeEntry.findFirst({
            where: { taskId, userId: session.user.id, endTime: null },
        });
        if (!running) return NextResponse.json({ error: "No running timer" }, { status: 400 });

        const endTime = new Date();
        const dur = Math.round((endTime.getTime() - new Date(running.startTime).getTime()) / 1000);

        const entry = await prisma.timeEntry.update({
            where: { id: running.id },
            data: { endTime, duration: dur },
        });
        return NextResponse.json(entry);
    }

    // MANUAL LOG
    if (action === "log") {
        if (!duration) return NextResponse.json({ error: "duration required for manual log" }, { status: 400 });
        const entry = await prisma.timeEntry.create({
            data: {
                taskId,
                userId: session.user.id,
                startTime: new Date(),
                endTime: new Date(),
                duration: parseInt(duration),
                note: note || null,
            },
        });
        return NextResponse.json(entry);
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
}

// DELETE - Delete a time entry
export async function DELETE(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

    const entry = await prisma.timeEntry.findUnique({
        where: { id },
        select: { userId: true, task: { select: { createdBy: true, assignedTo: true, column: { select: { projectId: true } } } } },
    });
    if (!entry) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const access = await getProjectAccess(entry.task.column.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not authorized" }, { status: 403 });

    const isOwnerOfEntry = entry.userId === session.user.id;
    const isManager = access.role === "owner" || (access.role === "admin" && canManageTask(access, entry.task));
    if (!isOwnerOfEntry && !isManager) {
        return NextResponse.json({ error: "Not authorized" }, { status: 403 });
    }

    await prisma.timeEntry.delete({ where: { id } });
    return NextResponse.json({ success: true });
}