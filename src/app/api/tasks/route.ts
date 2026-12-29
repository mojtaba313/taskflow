import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sendNotification } from "@/lib/notifications";
import { getProjectAccess, canAssignTo, canDeleteTask, canManageTask, canEditTaskDetails, canUpdateTaskStatusFor, hasPermission } from "@/lib/permissions";

export async function POST(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { title, description, userStory, acceptanceCriteria, technicalNotes, columnId, priority, status, dueDate, assignedTo, categoryId, sprintId } = await req.json();

    if (!title?.trim() || !columnId) {
        return NextResponse.json({ error: "Title and column are required" }, { status: 400 });
    }

    // Check project permission: only owner/admin can create tasks
    const column = await prisma.column.findUnique({
        where: { id: columnId },
        select: { projectId: true, project: { select: { name: true, slug: true } } },
    });
    if (!column) return NextResponse.json({ error: "Column not found" }, { status: 404 });

    const access = await getProjectAccess(column.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "createTask")) {
        return NextResponse.json({ error: "You do not have permission to create tasks" }, { status: 403 });
    }
    if (assignedTo) {
        if (access.role === "member") {
            if (assignedTo !== session.user.id) {
                return NextResponse.json({ error: "Members can only assign tasks to themselves" }, { status: 403 });
            }
        } else {
            if (!hasPermission(access, "assignTask")) {
                return NextResponse.json({ error: "You do not have permission to assign tasks" }, { status: 403 });
            }
            if (!canAssignTo(access, assignedTo)) {
                return NextResponse.json({ error: "You can only assign tasks to your members" }, { status: 403 });
            }
        }
    }

    if (sprintId && sprintId !== "none") {
        const sprint = await prisma.sprint.findUnique({ where: { id: sprintId }, select: { projectId: true } });
        if (!sprint || sprint.projectId !== column.projectId) {
            return NextResponse.json({ error: "Invalid sprint" }, { status: 400 });
        }
    }

    // Get max position in column
    const maxPos = await prisma.task.aggregate({
        where: { columnId },
        _max: { position: true },
    });

    const task = await prisma.task.create({
        data: {
            title: title.trim(),
            description: description || null,
            userStory: userStory || null,
            acceptanceCriteria: acceptanceCriteria || null,
            technicalNotes: technicalNotes || null,
            columnId,
            position: (maxPos._max.position ?? -1) + 1,
            priority: priority || "medium",
            status: status || "todo",
            dueDate: dueDate ? new Date(dueDate) : null,
            assignedTo: assignedTo || null,
            categoryId: categoryId && categoryId !== "none" ? categoryId : null,
            sprintId: sprintId && sprintId !== "none" ? sprintId : null,
            createdBy: session.user.id,
        },
        include: {
            assignee: { select: { id: true, name: true, email: true, avatar: true, color: true } },
            category: { select: { id: true, name: true, color: true } },
            sprint: { select: { id: true, name: true, startDate: true, endDate: true } },
            _count: { select: { comments: true, checklistItems: true } },
            checklistItems: { orderBy: { position: "asc" } },
        },
    });

    // Activity log
    await prisma.activityLog.create({
        data: {
            projectId: column.projectId,
            userId: session.user.id,
            action: "created",
            entityType: "task",
            entityId: task.id,
            details: JSON.stringify({ title: task.title }),
        },
    });

    // Notify assigned user via unified system (email + webhook + push)
    if (assignedTo && assignedTo !== session.user.id) {
        const formattedDue = dueDate
            ? new Date(dueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
            : undefined;

        await sendNotification({
            userId: assignedTo,
            title: "Task Assigned",
            message: `You've been assigned to "${task.title}" in ${column?.project?.name || "a project"}`,
            type: "task_assigned",
            data: {
                taskId: task.id,
                projectId: column?.projectId,
                slug: column?.project?.slug,
                taskTitle: task.title,
                projectName: column?.project?.name,
                assignedByName: session.user.name,
                priority: priority || "medium",
                dueDate: formattedDue,
            },
        });
    }

    return NextResponse.json(task, { status: 201 });
}

export async function PUT(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id, title, description, userStory, acceptanceCriteria, technicalNotes, columnId, position, priority, status, dueDate, assignedTo, isDone, isPinned, categoryId, sprintId } = await req.json();

    if (!id) return NextResponse.json({ error: "Task ID required" }, { status: 400 });

    const existingTask = await prisma.task.findUnique({
        where: { id },
        include: { column: { select: { projectId: true, project: { select: { name: true, slug: true } } } } },
    });

    if (!existingTask) return NextResponse.json({ error: "Task not found" }, { status: 404 });

    const access = await getProjectAccess(existingTask.column.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });

    const coreEdit = [title, description, userStory, acceptanceCriteria, technicalNotes, priority, dueDate, isPinned, categoryId, sprintId].some(v => v !== undefined);
    const assignChange = assignedTo !== undefined;
    const statusChange = [columnId, position, status, isDone].some(v => v !== undefined);

    if (access.role === "member") {
        // Members can only change tasks assigned to them
        if (existingTask.assignedTo !== session.user.id) {
            return NextResponse.json({ error: "You can only update tasks assigned to you" }, { status: 403 });
        }
        // Members cannot reassign tasks
        if (assignChange) {
            return NextResponse.json({ error: "Members cannot reassign tasks" }, { status: 403 });
        }
        // Full edit only on tasks they created and assigned to themselves
        if (coreEdit && !(existingTask.createdBy === session.user.id && existingTask.assignedTo === session.user.id)) {
            return NextResponse.json({ error: "Members can only edit tasks they created and assigned to themselves" }, { status: 403 });
        }
        // Members can only change task status / column position / done flag (already allowed above)
    } else {
        // Admin scope check
        if (access.role === "admin" && !canManageTask(access, existingTask)) {
            return NextResponse.json({ error: "You can only manage tasks of your members" }, { status: 403 });
        }
        if (coreEdit && !hasPermission(access, "editTask")) {
            return NextResponse.json({ error: "You do not have permission to edit tasks" }, { status: 403 });
        }
        if (coreEdit && access.role === "admin" && !canEditTaskDetails(access, existingTask)) {
            return NextResponse.json({ error: "You do not have permission to edit this task" }, { status: 403 });
        }
        if (assignChange) {
            if (!hasPermission(access, "assignTask")) {
                return NextResponse.json({ error: "You do not have permission to assign tasks" }, { status: 403 });
            }
            if (assignedTo && !canAssignTo(access, assignedTo)) {
                return NextResponse.json({ error: "You can only assign tasks to your members" }, { status: 403 });
            }
            // Changing assignment is a type of edit, so it follows the same
            // ownership rules as editing task details.
            if (!canEditTaskDetails(access, existingTask)) {
                return NextResponse.json({ error: "You do not have permission to edit this task" }, { status: 403 });
            }
        }
    }
    if (statusChange) {
        if (access.role === "member" && existingTask.assignedTo !== session.user.id) {
            return NextResponse.json({ error: "You can only update tasks assigned to you" }, { status: 403 });
        }
        if (access.role === "admin" && !canUpdateTaskStatusFor(access, existingTask)) {
            return NextResponse.json({ error: "You do not have permission to update this task" }, { status: 403 });
        }
        if (!hasPermission(access, "updateTaskStatus") && !hasPermission(access, "editTask")) {
            return NextResponse.json({ error: "You do not have permission to update task status" }, { status: 403 });
        }
    }

    const updateData: Record<string, unknown> = {};
    if (title !== undefined) updateData.title = title.trim();
    if (description !== undefined) updateData.description = description || null;
    if (userStory !== undefined) updateData.userStory = userStory || null;
    if (acceptanceCriteria !== undefined) updateData.acceptanceCriteria = acceptanceCriteria || null;
    if (technicalNotes !== undefined) updateData.technicalNotes = technicalNotes || null;
    if (columnId !== undefined) updateData.columnId = columnId;
    if (position !== undefined) updateData.position = position;
    if (priority !== undefined) updateData.priority = priority;
    if (status !== undefined) updateData.status = status;
    if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
    if (assignedTo !== undefined) updateData.assignedTo = assignedTo || null;
    if (isDone !== undefined) updateData.isDone = isDone;
    if (isPinned !== undefined) updateData.isPinned = isPinned;
    if (categoryId !== undefined) updateData.categoryId = categoryId && categoryId !== "none" ? categoryId : null;
    if (sprintId !== undefined) {
        if (sprintId && sprintId !== "none") {
            const sprint = await prisma.sprint.findUnique({ where: { id: sprintId }, select: { projectId: true } });
            if (!sprint || sprint.projectId !== existingTask.column.projectId) {
                return NextResponse.json({ error: "Invalid sprint" }, { status: 400 });
            }
        }
        updateData.sprintId = sprintId && sprintId !== "none" ? sprintId : null;
    }

    const task = await prisma.task.update({
        where: { id },
        data: updateData,
        include: {
            assignee: { select: { id: true, name: true, email: true, avatar: true, color: true } },
            category: { select: { id: true, name: true, color: true } },
            sprint: { select: { id: true, name: true, startDate: true, endDate: true } },
            _count: { select: { comments: true, checklistItems: true } },
            checklistItems: { orderBy: { position: "asc" } },
        },
    });

    // Notify if newly assigned via unified system
    if (assignedTo && assignedTo !== existingTask.assignedTo && assignedTo !== session.user.id) {
        const formattedDue = (dueDate !== undefined ? dueDate : existingTask.dueDate)
            ? new Date(dueDate !== undefined ? dueDate : existingTask.dueDate!).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
            : undefined;

        await sendNotification({
            userId: assignedTo,
            title: "Task Assigned",
            message: `You've been assigned to "${task.title}" in ${existingTask.column.project?.name || "a project"}`,
            type: "task_assigned",
            data: {
                taskId: task.id,
                projectId: existingTask.column.projectId,
                slug: existingTask.column.project?.slug,
                taskTitle: task.title,
                projectName: existingTask.column.project?.name,
                assignedByName: session.user.name,
                priority: priority || existingTask.priority,
                dueDate: formattedDue,
            },
        });
    }

    // Activity log
    await prisma.activityLog.create({
        data: {
            projectId: existingTask.column.projectId,
            userId: session.user.id,
            action: isDone !== undefined ? (isDone ? "completed" : "reopened") : "updated",
            entityType: "task",
            entityId: task.id,
            details: JSON.stringify({ title: task.title }),
        },
    });

    return NextResponse.json(task);
}

export async function DELETE(req: Request) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) return NextResponse.json({ error: "Task ID required" }, { status: 400 });

    const task = await prisma.task.findUnique({
        where: { id },
        include: { column: { select: { projectId: true } } },
    });

    if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });

    const access = await getProjectAccess(task.column.projectId, session.user.id);
    if (!access) return NextResponse.json({ error: "Not a project member" }, { status: 403 });
    if (!hasPermission(access, "deleteTask") && access.role !== "member") {
        return NextResponse.json({ error: "You do not have permission to delete tasks" }, { status: 403 });
    }
    if (!canDeleteTask(access, task)) {
        return NextResponse.json({ error: "You can only delete tasks you created and assigned to yourself" }, { status: 403 });
    }

    await prisma.task.delete({ where: { id } });

    await prisma.activityLog.create({
        data: {
            projectId: task.column.projectId,
            userId: session.user.id,
            action: "deleted",
            entityType: "task",
            entityId: id,
            details: JSON.stringify({ title: task.title }),
        },
    });

    return NextResponse.json({ success: true });
}
