"use client";

import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export type DetailDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  returnFocus?: () => HTMLElement | null;
  id?: string;
};

export function DetailDrawer({ open, onOpenChange, title, description, children, returnFocus, id }: DetailDrawerProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent id={id} className="record-drawer fixed inset-y-0 right-0 left-auto flex h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none p-0 sm:max-w-[480px]" finalFocus={returnFocus}>
        <DialogHeader className="shrink-0 border-b px-5 py-5 pr-14"><DialogTitle>{title}</DialogTitle><DialogDescription>{description || "선택한 항목의 상세 정보입니다."}</DialogDescription></DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
