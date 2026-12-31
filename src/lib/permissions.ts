import { prisma } from "@/lib/prisma";

export type ProjectRole = "owner" | "admin" | "member";

export type ProjectPermission =
    | "view"
    | "createTask"
    | "editTask"
    | "deleteTask"
    | "assignTask"
    | "updateTaskStatus"
    | "comment"
    | "manageMembers"
    | "manageRoles"
    | "manageSupervisors"
    | "editProject"
    | "deleteProject";

// Permissions the project owner can grant to an admin.
export const ADMIN_GRANTABLE_PERMISSIONS: ProjectPermission[] = [
    "createTask",
    "editTask",
    "deleteTask",
    "assignTask",
    "updateTaskStatus",
    "comment",
    "manageMembers",
    "editProject",
];

// A new admin gets no extra permissions until the owner grants them.
export const ADMIN_DEFAULT_PERMISSIONS: ProjectPermission[] = [];

const OWNER_PERMISSIONS: ProjectPermission[] = [
    "view",
    ...ADMIN_GRANTABLE_PERMISSIONS,
    "manageRoles",
    "manageSupervisors",
    "deleteProject",
];

const MEMBER_PERMISSIONS: ProjectPermission[] = [
    "view",
    "createTask",
    "editTask",
    "deleteTask",
    "updateTaskStatus",
    "comment",
];

export function normalizeRole(role: string | null | undefined): ProjectRole {
    if (role === "owner" || role === "admin") return role;
    return "member";
}

export function filterGrantablePermissions(permissions: unknown): ProjectPermission[] {
    if (!Array.isArray(permissions)) return [];
    return Array.from(new Set(
        permissions.filter((p): p is ProjectPermission =>
            typeof p === "string" && (ADMIN_GRANTABLE_PERMISSIONS as string[]).includes(p)
        )
    ));
}

export interface ProjectAccess {
    userId: string;
    projectId: string;
    ownerId: string;
    role: ProjectRole;
    permissions: ProjectPermission[];
    /**
     * For an admin, the member user IDs assigned to this admin by the owner.
     * The admin can assign tasks only to these members (and to themselves).
     */
    supervisedMemberIds: string[];
}

/**
 * Resolve the requester's role, effective permissions and supervised members
 * in a project. Returns null when the user is not part of the project.
 */
export async function getProjectAccess(projectId: string, userId: string): Promise<ProjectAccess | null> {
    const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { ownerId: true },
    });
    if (!project) return null;

    const base = { userId, projectId, ownerId: project.ownerId };

    if (project.ownerId === userId) {
        return {
            ...base,
            role: "owner",
            permissions: OWNER_PERMISSIONS,
            supervisedMemberIds: [],
        };
    }

    const member = await prisma.projectMember.findUnique({
        where: { projectId_userId: { projectId, userId } },
        select: { role: true, permissions: true },
    });
    if (!member) return null;

    const role = normalizeRole(member.role);
    if (role === "owner") {
        return {
            ...base,
            role: "owner",
            permissions: OWNER_PERMISSIONS,
            supervisedMemberIds: [],
        };
    }
    if (role === "admin") {
        const granted = filterGrantablePermissions(member.permissions);
        const supervisions = await prisma.memberSupervision.findMany({
            where: { projectId, adminId: userId },
            select: { memberId: true },
        });
        return {
            ...base,
            role,
            permissions: Array.from(new Set<ProjectPermission>(["view", ...granted])),
            supervisedMemberIds: supervisions.map(s => s.memberId),
        };
    }

    return {
        ...base,
        role: "member",
        permissions: MEMBER_PERMISSIONS,
        supervisedMemberIds: [],
    };
}

export function hasPermission(access: ProjectAccess | null, permission: ProjectPermission): boolean {
    return !!access && access.permissions.includes(permission);
}

/**
 * Check whether the requester can assign a task to the target user.
 * The owner can assign to anyone. An admin can assign only to themselves
 * or to members assigned to that admin by the owner.
 */
export function canAssignTo(access: ProjectAccess, targetUserId: string): boolean {
    if (access.role === "owner") return true;
    if (access.role !== "admin") return false;
    return targetUserId === access.userId || access.supervisedMemberIds.includes(targetUserId);
}

/**
 * Check whether the requester can delete a task.
 * - Owner: any task in the project.
 * - Admin: tasks of supervised members, and tasks they created for themselves.
 * - A task assigned to a user can be deleted by that user only if they created it.
 */
export function canDeleteTask(
    access: ProjectAccess,
    task: { createdBy: string | null; assignedTo: string | null }
): boolean {
    if (!hasPermission(access, "deleteTask")) return false;
    if (access.role === "owner") return true;
    if (access.role === "member") {
        return task.createdBy === access.userId && task.assignedTo === access.userId;
    }
    if (access.role !== "admin") return false;

    // Task assigned to the admin: allowed only when the admin created it.
    if (task.assignedTo === access.userId) {
        return task.createdBy === access.userId;
    }
    // Task assigned to a member supervised by the admin.
    if (task.assignedTo && access.supervisedMemberIds.includes(task.assignedTo)) {
        return true;
    }
    // Unassigned task created by the admin.
    if (!task.assignedTo && task.createdBy === access.userId) {
        return true;
    }
    return false;
}

/**
 * Tasks an admin can manage (edit status, edit details, delete) by scope.
 * Owner can manage any task. A member can only touch tasks assigned to them.
 */
export function canManageTask(
    access: ProjectAccess,
    task: { createdBy: string | null; assignedTo: string | null }
): boolean {
    if (access.role === "owner") return true;
    if (access.role === "admin") {
        if (task.assignedTo === access.userId) return true;
        if (task.assignedTo && access.supervisedMemberIds.includes(task.assignedTo)) return true;
        if (!task.assignedTo && task.createdBy === access.userId) return true;
        return false;
    }
    // member
    return task.assignedTo === access.userId;
}

/**
 * Full edit of task fields (title, description, priority, due date, pin,
 * checklist) is allowed for owner/admin in scope, and for a member only on
 * a task they created and assigned to themselves.
 */
export function canEditTaskDetails(
    access: ProjectAccess,
    task: { createdBy: string | null; assignedTo: string | null }
): boolean {
    if (!hasPermission(access, "editTask")) return false;
    if (access.role === "owner") return true;
    if (access.role === "admin") {
        // Full edit (title, description, priority, ...) is allowed only on
        // tasks the admin can delete: self-created tasks assigned to
        // themselves, tasks of supervised members, and unassigned tasks they
        // created. An admin assigned a task by the owner cannot edit its
        // details.
        if (task.assignedTo === access.userId) return task.createdBy === access.userId;
        if (task.assignedTo && access.supervisedMemberIds.includes(task.assignedTo)) return true;
        if (!task.assignedTo && task.createdBy === access.userId) return true;
        return false;
    }
    // member
    return task.createdBy === access.userId && task.assignedTo === access.userId;
}

/**
 * Status / move / done updates.
 */
export function canUpdateTaskStatusFor(
    access: ProjectAccess,
    task: { createdBy: string | null; assignedTo: string | null }
): boolean {
    if (!hasPermission(access, "updateTaskStatus") && !hasPermission(access, "editTask")) return false;
    if (access.role === "owner") return true;
    if (access.role === "admin") return canManageTask(access, task);
    // member
    return task.assignedTo === access.userId;
}
