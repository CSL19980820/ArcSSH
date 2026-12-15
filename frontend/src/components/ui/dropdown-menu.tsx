"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { CheckIcon, ChevronRightIcon, CircleIcon } from "@/components/icons"
import { ARC_FLOATING_MENU_ATTR, claimHoverMenu, releaseHoverMenu } from "@/components/ui/hover-menu"
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui"

interface HoverDropdownContextValue {
  enabled: boolean
  isHoverMode: () => boolean
  shouldPreventCloseAutoFocus: () => boolean
  onTriggerPointerEnter: (e: React.PointerEvent) => void
  onTriggerPointerLeave: (e: React.PointerEvent) => void
  onTriggerPointerDown: (e: React.PointerEvent) => void
  onContentPointerEnter: (e: React.PointerEvent) => void
  onContentPointerLeave: (e: React.PointerEvent) => void
}

const HoverDropdownContext = React.createContext<HoverDropdownContextValue | null>(null)

function DropdownMenu({
  openOnHover = false,
  hoverOpenDelay = 85,
  hoverCloseDelay = 180,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  modal,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root> & {
  openOnHover?: boolean
  hoverOpenDelay?: number
  hoverCloseDelay?: number
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isControlled = openProp !== undefined
  const isOpen = isControlled ? Boolean(openProp) : uncontrolledOpen
  const isOpenRef = React.useRef(isOpen)
  isOpenRef.current = isOpen

  const openModeRef = React.useRef<'closed' | 'hover' | 'click'>(isOpen ? 'click' : 'closed')
  const preventCloseAutoFocusRef = React.useRef(false)
  const openTimerRef = React.useRef<number | null>(null)
  const closeTimerRef = React.useRef<number | null>(null)
  const menuIdRef = React.useRef(Symbol('hover-dropdown'))
  const onOpenChangeRef = React.useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  const clearTimers = React.useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = null
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const applyOpenState = React.useCallback(
    (next: boolean) => {
      if (next) preventCloseAutoFocusRef.current = false
      if (!isControlled) setUncontrolledOpen(next)
      if (next !== isOpenRef.current) {
        onOpenChangeRef.current?.(next)
      }
    },
    [isControlled]
  )

  const closeImmediately = React.useCallback(() => {
    clearTimers()
    preventCloseAutoFocusRef.current = openModeRef.current === 'hover'
    openModeRef.current = 'closed'
    releaseHoverMenu(menuIdRef.current)
    applyOpenState(false)
  }, [applyOpenState, clearTimers])

  React.useEffect(() => {
    if (!isOpen) {
      openModeRef.current = 'closed'
      releaseHoverMenu(menuIdRef.current)
    } else {
      preventCloseAutoFocusRef.current = false
    }
  }, [isOpen])

  React.useEffect(() => {
    const id = menuIdRef.current
    return () => {
      clearTimers()
      releaseHoverMenu(id)
    }
  }, [clearTimers])

  const handleRootOpenChange = React.useCallback(
    (next: boolean) => {
      if (!openOnHover) {
        applyOpenState(next)
        return
      }
      clearTimers()
      if (next) {
        preventCloseAutoFocusRef.current = false
        if (openModeRef.current === 'closed') {
          openModeRef.current = 'click'
        }
        claimHoverMenu(menuIdRef.current, closeImmediately)
      } else {
        preventCloseAutoFocusRef.current = openModeRef.current === 'hover'
        openModeRef.current = 'closed'
        releaseHoverMenu(menuIdRef.current)
      }
      applyOpenState(next)
    },
    [applyOpenState, clearTimers, closeImmediately, openOnHover]
  )

  const scheduleCloseIfHover = React.useCallback(() => {
    if (openModeRef.current !== 'hover') return
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      if (openModeRef.current === 'hover') {
        closeImmediately()
      }
    }, hoverCloseDelay)
  }, [closeImmediately, hoverCloseDelay])

  const hoverCtx = React.useMemo<HoverDropdownContextValue | null>(() => {
    if (!openOnHover) return null
    return {
      enabled: true,
      isHoverMode: () => openModeRef.current === 'hover',
      shouldPreventCloseAutoFocus: () =>
        preventCloseAutoFocusRef.current || openModeRef.current === 'hover',
      onTriggerPointerEnter: (e) => {
        if (e.pointerType !== 'mouse') return
        if (closeTimerRef.current !== null) {
          window.clearTimeout(closeTimerRef.current)
          closeTimerRef.current = null
        }
        if (isOpenRef.current) return
        if (openTimerRef.current !== null) {
          window.clearTimeout(openTimerRef.current)
        }
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null
          openModeRef.current = 'hover'
          claimHoverMenu(menuIdRef.current, closeImmediately)
          applyOpenState(true)
        }, hoverOpenDelay)
      },
      onTriggerPointerLeave: (e) => {
        if (e.pointerType !== 'mouse') return
        if (openTimerRef.current !== null) {
          window.clearTimeout(openTimerRef.current)
          openTimerRef.current = null
        }
        scheduleCloseIfHover()
      },
      onTriggerPointerDown: (e) => {
        if (e.button !== 0 || e.ctrlKey) return
        clearTimers()
        if (isOpenRef.current && openModeRef.current === 'hover') {
          // 悬停已经展开菜单时点击按钮，升级为点击钉住而不是瞬间收起
          e.preventDefault()
          openModeRef.current = 'click'
          claimHoverMenu(menuIdRef.current, closeImmediately)
          return
        }
        if (!isOpenRef.current) {
          openModeRef.current = 'click'
          claimHoverMenu(menuIdRef.current, closeImmediately)
          return
        }
        openModeRef.current = 'closed'
        releaseHoverMenu(menuIdRef.current)
      },
      onContentPointerEnter: (e) => {
        if (e.pointerType !== 'mouse') return
        if (closeTimerRef.current !== null) {
          window.clearTimeout(closeTimerRef.current)
          closeTimerRef.current = null
        }
      },
      onContentPointerLeave: (e) => {
        if (e.pointerType !== 'mouse') return
        scheduleCloseIfHover()
      }
    }
  }, [applyOpenState, clearTimers, closeImmediately, hoverOpenDelay, openOnHover, scheduleCloseIfHover])

  if (!openOnHover) {
    return (
      <DropdownMenuPrimitive.Root
        data-slot="dropdown-menu"
        open={openProp}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        modal={modal}
        {...props}
      >
        {children}
      </DropdownMenuPrimitive.Root>
    )
  }

  return (
    <HoverDropdownContext.Provider value={hoverCtx}>
      <DropdownMenuPrimitive.Root
        data-slot="dropdown-menu"
        open={isOpen}
        onOpenChange={handleRootOpenChange}
        modal={modal ?? false}
        {...props}
      >
        {children}
      </DropdownMenuPrimitive.Root>
    </HoverDropdownContext.Provider>
  )
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return (
    <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
  )
}

function DropdownMenuTrigger({
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  const hoverCtx = React.useContext(HoverDropdownContext)
  return (
    <DropdownMenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      onPointerEnter={(e) => {
        onPointerEnter?.(e)
        hoverCtx?.onTriggerPointerEnter(e)
      }}
      onPointerLeave={(e) => {
        onPointerLeave?.(e)
        hoverCtx?.onTriggerPointerLeave(e)
      }}
      onPointerDown={(e) => {
        onPointerDown?.(e)
        if (!e.defaultPrevented) {
          hoverCtx?.onTriggerPointerDown(e)
        }
      }}
      {...props}
    />
  )
}

function DropdownMenuContent({
  className,
  sideOffset = 4,
  onPointerEnter,
  onPointerLeave,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  const hoverCtx = React.useContext(HoverDropdownContext)
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        {...{ [ARC_FLOATING_MENU_ATTR]: 'true' }}
        sideOffset={sideOffset}
        onPointerEnter={(e) => {
          onPointerEnter?.(e)
          hoverCtx?.onContentPointerEnter(e)
        }}
        onPointerLeave={(e) => {
          onPointerLeave?.(e)
          hoverCtx?.onContentPointerLeave(e)
        }}
        onCloseAutoFocus={(e) => {
          onCloseAutoFocus?.(e)
          if (hoverCtx?.shouldPreventCloseAutoFocus()) {
            e.preventDefault()
          }
        }}
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[9.5rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-xl p-1.5 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim",
          className
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return (
    <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "relative flex h-7 cursor-pointer items-center gap-2 rounded-[6px] px-2.5 text-base outline-hidden select-none transition-[color,background-color,transform] duration-115 ease-[var(--ease-press)] active:scale-[0.985] focus:bg-accent focus:text-accent-foreground data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 data-[inset]:pl-8 data-[variant=destructive]:text-danger data-[variant=destructive]:focus:bg-[var(--status-danger-bg)] data-[variant=destructive]:focus:text-danger [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:*:[svg]:text-danger!",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      className={cn(
        "relative flex h-7 cursor-pointer items-center gap-2 rounded-[6px] pr-2.5 pl-7 text-base outline-hidden select-none transition-[color,background-color,transform] duration-115 ease-[var(--ease-press)] active:scale-[0.985] focus:bg-accent focus:text-accent-foreground data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      checked={checked}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center text-brand">
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon className="size-3.5" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(
        "relative flex h-7 cursor-pointer items-center gap-2 rounded-[6px] pr-2.5 pl-7 text-base outline-hidden select-none transition-[color,background-color,transform] duration-115 ease-[var(--ease-press)] active:scale-[0.985] focus:bg-accent focus:text-accent-foreground data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center text-brand">
        <DropdownMenuPrimitive.ItemIndicator>
          <CircleIcon className="size-2 fill-current" />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-2.5 py-1 text-xs font-medium text-subtle-foreground data-[inset]:pl-8",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1.5 my-1 h-px bg-line-subtle", className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto pl-4 text-xs text-subtle-foreground tabular-nums",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "flex h-7 cursor-pointer items-center gap-2 rounded-[6px] px-2.5 text-base outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-[inset]:pl-8 data-[state=open]:bg-accent data-[state=open]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-3.5" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

function DropdownMenuSubContent({
  className,
  sideOffset = 4,
  alignOffset = -6,
  collisionPadding = 8,
  onPointerEnter,
  onPointerLeave,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  const hoverCtx = React.useContext(HoverDropdownContext)
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.SubContent
        data-slot="dropdown-menu-sub-content"
        {...{ [ARC_FLOATING_MENU_ATTR]: 'true' }}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        onPointerEnter={(e) => {
          onPointerEnter?.(e)
          hoverCtx?.onContentPointerEnter(e)
        }}
        onPointerLeave={(e) => {
          onPointerLeave?.(e)
          hoverCtx?.onContentPointerLeave(e)
        }}
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[8.5rem] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-xl p-1.5 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim",
          className
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
