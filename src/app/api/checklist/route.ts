import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getProjectAccess, hasPermission, canEditTaskDetails } from "@/lib/permissions";

export async function POST(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { taskId, text } = await req.json();

    if (!taskId || !text?.trim()) {
        return NextResponse.json({ error: "Task ID and text are required" }, { status: 400 });
    }

    const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { createdBy: true, assignedTo: true, column: { select: { projectId: true } } },
    });
    if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });

    const access = await getProjectAccess(task.column.projectId, session.user.id);
    if (!access || !hasPermission(access, "editTask") || !canEditTaskDetails(access, task)) {
        return NextResponse.json({ error: "Not authorized to edit checklist" }, { status: 403 });
    }

    const maxPos = await prisma.checklistItem.aggregate({
        where: { taskId },
        _max: { position: true },
    });

    const item = await prisma.checklistItem.create({
        data: {
            taskId,
            text: text.trim(),
            position: (maxPos._max.position ?? -1) + 1,
        },
    });

    return NextResponse.json(item, { status: 201 });
}

export async function PUT(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id, text, checked } = await req.json();

    if (!id) return NextResponse.json({ error: "Item ID required" }, { status: 400 });

    const existing = await prisma.checklistItem.findUnique({
        where: { id },
        select: { task: { select: { createdBy: true, assignedTo: true, column: { select: { projectId: true } } } } },
    });
    if (!existing) return NextResponse.json({ error: "Item not found" }, { status: 404 });

    const access = await getProjectAccess(existing.task.column.projectId, session.user.id);
    if (!access || !hasPermission(access, "editTask") || !canEditTaskDetails(access, existing.task)) {
        return NextResponse.json({ error: "Not authorized to edit checklist" }, { status: 403 });
    }

    const item = await prisma.checklistItem.update({
        where: { id },
        data: {
            ...(text !== undefined && { text: text.trim() }),
            ...(checked !== undefined && { checked }),
        },
    });

    return NextResponse.json(item);
}

export async function DELETE(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) return NextResponse.json({ error: "Item ID required" }, { status: 400 });

    const existing = await prisma.checklistItem.findUnique({
        where: { id },
        select: { task: { select: { createdBy: true, assignedTo: true, column: { select: { projectId: true } } } } },
    });
    if (!existing) return NextResponse.json({ error: "Item not found" }, { status: 404 });

    const access = await getProjectAccess(existing.task.column.projectId, session.user.id);
    if (!access || !hasPermission(access, "editTask") || !canEditTaskDetails(access, existing.task)) {
        return NextResponse.json({ error: "Not authorized to edit checklist" }, { status: 403 });
    }

    await prisma.checklistItem.delete({ where: { id } });

    return NextResponse.json({ success: true });
}
