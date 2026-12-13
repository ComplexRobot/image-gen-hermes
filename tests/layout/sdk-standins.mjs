// Stand-ins for the Hermes desktop SDK, shared by the Node load test (jsdom) and the layout page
// (headless Chromium). Components render plain DOM with the class names the real components use,
// so the app's own CSS (compiled by the layout script) styles them much as the app does.
//
// buildNamespace() returns an object with exactly the real SDK's export names: names modelled
// here get these stand-ins, constants get the values read from the SDK source, and every other
// name gets a recording stub (a component that renders its children, or a no-op function).
import * as React from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import { atom, computed } from 'nanostores'
import { useStore } from '@nanostores/react'

const { createContext, useContext, useEffect, useMemo, useRef, useState, cloneElement, isValidElement } = React

// ---------------------------------------------------------------------------------------------
// helpers

export function cn(...parts) {
  const out = []
  const walk = p => {
    if (!p) return
    if (typeof p === 'string' || typeof p === 'number') out.push(String(p))
    else if (Array.isArray(p)) p.forEach(walk)
    else if (typeof p === 'object') for (const [k, v] of Object.entries(p)) if (v) out.push(k)
  }
  parts.forEach(walk)
  return out.join(' ')
}

export function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf(node.props?.children)
  return ''
}

function useControllable(value, defaultValue, onChange) {
  const [inner, setInner] = useState(defaultValue)
  const controlled = value !== undefined
  const current = controlled ? value : inner
  const set = next => {
    if (!controlled) setInner(next)
    onChange?.(next)
  }
  return [current, set]
}

function asChildOr(tag, { asChild, children, ...props }) {
  if (asChild && isValidElement(children)) {
    const childProps = children.props || {}
    const merged = { ...props, ...childProps, className: cn(props.className, childProps.className) }
    if (props.onClick && childProps.onClick) {
      merged.onClick = e => {
        childProps.onClick(e)
        props.onClick(e)
      }
    }
    return cloneElement(children, merged)
  }
  return jsx(tag, { ...props, children })
}

// ---------------------------------------------------------------------------------------------
// icons and tooltips

export function Codicon({ className, name, size, spinning, style, ...props }) {
  return jsx('i', {
    'aria-hidden': 'true',
    className: cn('codicon', `codicon-${name}`, spinning && 'codicon-modifier-spin', className),
    'data-codicon': name,
    style: { ...(size != null && size !== '' ? { fontSize: size } : {}), ...style },
    ...props
  })
}

export function DisclosureCaret({ className, open, size = '0.75rem', durationMs, ease, instant, ...props }) {
  return jsx(Codicon, {
    name: 'chevron-right',
    size,
    className: cn('transition-transform', className),
    style: { transform: open ? 'rotate(90deg)' : 'none' },
    'data-disclosure': open ? 'open' : 'closed',
    ...props
  })
}

// The real Tip clones its child as a Radix trigger. The stand-in clones it with `data-tip`, which
// the layout probe reads as the element's tooltip.
export function Tip({ label, children, disabled, hoverable, open, onOpenChange, delayDuration, side, ...rest }) {
  if (!label) return jsx(Fragment, { children })
  const tip = typeof label === 'string' ? label : textOf(label)
  if (isValidElement(children)) return cloneElement(children, { 'data-tip': tip })
  return jsx('span', { 'data-tip': tip, children })
}

const TooltipCtx = createContext(null)
export function TooltipProvider({ children }) {
  return jsx(Fragment, { children })
}
export function Tooltip({ children }) {
  return jsx('span', { 'data-tooltip-root': '', style: { display: 'contents' }, children })
}
export function TooltipTrigger({ asChild, children, ...props }) {
  if (asChild && isValidElement(children)) return cloneElement(children, { ...props, 'data-tooltip-trigger': '' })
  return jsx('span', { ...props, 'data-tooltip-trigger': '', children })
}
export function TooltipContent({ children }) {
  return jsx('span', { 'data-tooltip-content': '', hidden: true, children })
}

// A lucide-shaped placeholder for any `icons.<Name>`.
function makeIcon(name) {
  function Icon({ className, size, strokeWidth, ...props }) {
    return jsxs('svg', {
      viewBox: '0 0 24 24',
      width: size || '1em',
      height: size || '1em',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: strokeWidth || 2,
      className: cn('lucide', className),
      'data-icon': name,
      ...props,
      children: [jsx('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3 }), jsx('path', { d: 'M8 12h8' })]
    })
  }
  Icon.displayName = `icons.${name}`
  return Icon
}
const iconCache = new Map()
export const icons = new Proxy(
  {},
  {
    get(_, key) {
      if (typeof key !== 'string' || key === 'then') return undefined
      if (!iconCache.has(key)) iconCache.set(key, makeIcon(key))
      return iconCache.get(key)
    },
    has: () => true
  }
)

// ---------------------------------------------------------------------------------------------
// controls

const BUTTON_BASE =
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[2.5px] text-xs leading-4 font-medium whitespace-nowrap shadow-none transition-all duration-100 focus-visible:outline-hidden disabled:pointer-events-none disabled:cursor-default disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5"
const BUTTON_VARIANTS = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/90',
  destructive: 'bg-destructive text-white hover:bg-destructive/90 dark:bg-destructive/60',
  destructiveOutline: 'bg-destructive/12 text-destructive hover:bg-destructive/20',
  outline:
    'bg-transparent text-(--ui-text-primary) shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ui-stroke-secondary)_50%,transparent)] hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)',
  secondary: 'bg-(--ui-bg-quaternary) text-(--ui-text-primary) hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)',
  chip: 'bg-(--ui-bg-quaternary) text-(--ui-text-primary) hover:bg-(--chrome-action-hover)',
  ghost: 'text-(--ui-text-secondary) hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)',
  grip: 'bg-transparent text-(--ui-text-tertiary) transition-colors hover:text-(--ui-text-secondary)',
  floating: 'bg-popover text-(--ui-text-secondary) shadow-md hover:text-(--ui-text-primary)',
  link: 'text-primary underline-offset-4 hover:underline',
  text: 'text-muted-foreground underline-offset-4 hover:text-foreground hover:underline',
  textStrong: 'font-semibold text-muted-foreground underline underline-offset-4 hover:text-foreground'
}
const BUTTON_SIZES = {
  default: 'px-3 py-1.5 has-[>svg]:px-2.5',
  xs: "gap-1 px-2 py-0.5 text-[0.6875rem] leading-4 has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
  sm: 'px-2.5 py-1 has-[>svg]:px-2',
  lg: 'px-5 py-2 text-sm leading-5 has-[>svg]:px-4',
  touch: 'min-h-11 min-w-11 px-3 py-2 text-sm',
  inline: 'h-auto gap-1 p-0 has-[>svg]:px-0',
  micro: "h-auto gap-0.5 px-1 py-0 text-xs leading-4 font-normal has-[>svg]:px-0.5 [&_svg:not([class*='size-'])]:size-3",
  icon: 'size-9 rounded-[4px]',
  'icon-xs': "size-6 rounded-[4px] [&_svg:not([class*='size-'])]:size-3",
  'icon-compact': 'size-7 rounded-[4px]',
  'icon-sm': 'size-8 rounded-[4px]',
  'icon-lg': 'size-10 rounded-[4px]',
  grip: 'h-4 w-12 rounded-full p-0',
  'icon-titlebar': 'size-7 rounded-[4px]'
}

export function Button({ className, variant = 'default', size = 'default', asChild, loading, type, children, ...props }) {
  const cls = cn(BUTTON_BASE, BUTTON_VARIANTS[variant] || BUTTON_VARIANTS.default, BUTTON_SIZES[size] || BUTTON_SIZES.default, className)
  return asChildOr('button', {
    asChild,
    type: asChild ? undefined : type || 'button',
    'data-slot': 'button',
    'data-variant': variant,
    'data-size': size,
    className: cls,
    ...props,
    children: loading ? [jsx(Codicon, { key: 'l', name: 'loading', spinning: true }), children] : children
  })
}

export function RowButton({ className, children, ...props }) {
  return jsx('button', { type: 'button', 'data-slot': 'row-button', className, ...props, children })
}

const CONTROL =
  'desktop-input-chrome w-full min-w-0 rounded-[2.5px] border text-xs leading-4 text-foreground outline-none placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50'
const CONTROL_SIZES = { xs: 'px-2 py-0.5 text-[0.6875rem] leading-4', sm: 'px-2 py-1', default: 'px-2.5 py-1.5', lg: 'px-3 py-2 text-sm leading-5' }

export function Input({ className, size = 'default', prefix, suffix, ...props }) {
  return jsx('input', { 'data-slot': 'input', className: cn(CONTROL, CONTROL_SIZES[size], className), ...props })
}
export function Textarea({ className, size = 'default', ...props }) {
  return jsx('textarea', { 'data-slot': 'textarea', className: cn(CONTROL, CONTROL_SIZES[size], 'min-h-16', className), ...props })
}
export function SearchField({ className, value, onChange, onValueChange, placeholder, ...props }) {
  return jsx('input', {
    type: 'search',
    className: cn(CONTROL, CONTROL_SIZES.default, className),
    value,
    placeholder,
    onChange: e => {
      onChange?.(e)
      onValueChange?.(e.target.value)
    },
    ...props
  })
}

export function SegmentedControl({ className, disabled = false, onChange, options, sizing = 'equal', value }) {
  return jsx('div', {
    className: cn(
      'inline-grid w-fit grid-flow-col gap-0.5 rounded-[5px] bg-(--ui-bg-tertiary) p-0.5',
      sizing === 'equal' ? 'auto-cols-fr' : 'auto-cols-max',
      disabled && 'opacity-50',
      className
    ),
    'data-slot': 'segmented-control',
    children: (options || []).map(({ id, label, icon: Icon }) =>
      jsxs(
        'button',
        {
          type: 'button',
          'aria-pressed': value === id,
          'data-id': id,
          disabled,
          onClick: () => onChange?.(id),
          className: cn(
            'flex items-center justify-center gap-1 rounded-[3px] px-2.5 py-0.5 text-[0.6875rem] font-medium transition-colors',
            value === id ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
          ),
          children: [Icon ? jsx(Icon, { className: 'size-3' }, 'i') : null, label]
        },
        id
      )
    )
  })
}

// Same markup and classes as components/ui/switch.tsx (default size) over Radix's Switch.Root,
// which renders a button with role="switch", aria-checked, data-state and value="on".
const SWITCH_ROOT =
  'peer inline-flex shrink-0 items-center rounded-full border border-[color-mix(in_srgb,var(--dt-foreground)_18%,transparent)] bg-[color-mix(in_srgb,var(--dt-background)_58%,var(--dt-input))] shadow-[inset_0_0_0_0.0625rem_color-mix(in_srgb,var(--dt-foreground)_8%,transparent)] transition-colors focus-visible:outline-hidden focus-visible:border-ring focus-visible:ring-[0.1875rem] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-transparent data-[state=checked]:bg-primary disabled:data-[state=checked]:bg-(--ui-text-tertiary)'
const SWITCH_THUMB =
  'pointer-events-none block rounded-full bg-foreground shadow-[0_0.0625rem_0.1875rem_color-mix(in_srgb,var(--dt-background)_50%,transparent)] ring-0 transition-transform data-[state=unchecked]:translate-x-0 data-[state=checked]:bg-background'
const SWITCH_SIZES = { default: ['h-5 w-9', 'size-4 data-[state=checked]:translate-x-4'], xs: ['h-4 w-7', 'size-3 data-[state=checked]:translate-x-3.5'] }

export function Switch({ checked, defaultChecked, onCheckedChange, disabled, className, size = 'default', ...props }) {
  const [on, set] = useControllable(checked, defaultChecked ?? false, onCheckedChange)
  const state = on ? 'checked' : 'unchecked'
  const [rootSize, thumbSize] = SWITCH_SIZES[size] || SWITCH_SIZES.default
  return jsx('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': Boolean(on),
    'data-state': state,
    'data-disabled': disabled ? '' : undefined,
    value: 'on',
    disabled,
    onClick: () => set(!on),
    className: cn(SWITCH_ROOT, rootSize, className),
    'data-slot': 'switch',
    ...props,
    children: jsx('span', { 'data-state': state, className: cn(SWITCH_THUMB, thumbSize), 'data-slot': 'switch-thumb' })
  })
}

export function Checkbox({ checked, defaultChecked, onCheckedChange, disabled, className, ...props }) {
  const [on, set] = useControllable(checked, defaultChecked ?? false, onCheckedChange)
  return jsx('button', {
    type: 'button',
    role: 'checkbox',
    'aria-checked': Boolean(on),
    disabled,
    onClick: () => set(!on),
    className: cn('inline-grid size-3.5 place-items-center rounded-[3px] border border-(--ui-stroke-primary)', on && 'bg-primary text-primary-foreground', className),
    ...props,
    children: on ? jsx(Codicon, { name: 'check', size: '0.65rem' }) : null
  })
}

// Select (Radix-shaped): Select > SelectTrigger > SelectValue, SelectContent > SelectItem.
const SelectCtx = createContext(null)
export function Select({ value, defaultValue, onValueChange, disabled, children, open: openProp, onOpenChange }) {
  const [current, setCurrent] = useControllable(value, defaultValue, onValueChange)
  const [open, setOpen] = useControllable(openProp, false, onOpenChange)
  const labels = useRef(new Map())
  const [, bump] = useState(0)
  const ctx = useMemo(
    () => ({ value: current, setValue: setCurrent, open, setOpen, disabled, labels, bump }),
    [current, open, disabled]
  )
  return jsx(SelectCtx.Provider, { value: ctx, children: jsx('span', { className: 'relative inline-flex', 'data-slot': 'select', children }) })
}
export function SelectTrigger({ className, children, ...props }) {
  const ctx = useContext(SelectCtx)
  return jsxs('button', {
    type: 'button',
    role: 'combobox',
    'aria-expanded': Boolean(ctx?.open),
    disabled: ctx?.disabled,
    onClick: () => ctx?.setOpen(!ctx.open),
    className: cn(CONTROL, CONTROL_SIZES.sm, 'inline-flex items-center justify-between gap-1', className),
    ...props,
    children: [children, jsx(Codicon, { name: 'chevron-down', size: '0.7rem' }, 'c')]
  })
}
export function SelectValue({ placeholder }) {
  const ctx = useContext(SelectCtx)
  const label = ctx?.labels.current.get(ctx.value)
  return jsx('span', { 'data-slot': 'select-value', children: label ?? ctx?.value ?? placeholder })
}
export function SelectContent({ className, children }) {
  const ctx = useContext(SelectCtx)
  // Always mounted so items register their labels; hidden while closed.
  return jsx('div', {
    role: 'listbox',
    hidden: !ctx?.open,
    className: cn('absolute left-0 top-full z-50 mt-1 min-w-full rounded-[4px] bg-popover p-1 text-popover-foreground shadow-md', className),
    children
  })
}
export function SelectItem({ value, children, className, disabled }) {
  const ctx = useContext(SelectCtx)
  const label = typeof children === 'string' ? children : textOf(children)
  useEffect(() => {
    if (ctx && ctx.labels.current.get(value) !== label) {
      ctx.labels.current.set(value, label)
      ctx.bump(n => n + 1)
    }
  }, [value, label])
  return jsx('button', {
    type: 'button',
    role: 'option',
    'aria-selected': ctx?.value === value,
    disabled,
    onClick: () => {
      ctx?.setValue(value)
      ctx?.setOpen(false)
    },
    className: cn('flex w-full items-center rounded-[3px] px-2 py-1 text-left text-xs hover:bg-(--ui-row-hover-background)', className),
    children
  })
}
export const SelectGroup = ({ children }) => jsx('div', { role: 'group', children })
export const SelectLabel = ({ children }) => jsx('div', { className: 'px-2 py-1 text-[0.65rem] text-muted-foreground', children })

// Open/close families: Dialog, Popover, DropdownMenu, ContextMenu.
function makeDisclosure(prefix, contentClass, { modal = false } = {}) {
  const Ctx = createContext(null)
  function Root({ open, defaultOpen, onOpenChange, children }) {
    const [isOpen, setOpen] = useControllable(open, defaultOpen ?? false, onOpenChange)
    return jsx(Ctx.Provider, { value: { open: isOpen, setOpen }, children })
  }
  function Trigger({ asChild, children, ...props }) {
    const ctx = useContext(Ctx)
    const handler = prefix === 'ContextMenu' ? 'onContextMenu' : 'onClick'
    return asChildOr(prefix === 'ContextMenu' ? 'span' : 'button', {
      asChild,
      ...(asChild || prefix === 'ContextMenu' ? {} : { type: 'button' }),
      ...props,
      [handler]: e => {
        if (prefix === 'ContextMenu') e.preventDefault()
        ctx?.setOpen(!ctx.open)
      },
      children
    })
  }
  function Content({ className, children, overlayClassName, showCloseButton = true, fitContent = false, bodyClassName, blurBackdrop = true, banner, bannerTone, chrome, onOpenAutoFocus, onCloseAutoFocus, ...props }) {
    const ctx = useContext(Ctx)
    if (!ctx?.open) return null
    if (modal) {
      // Same shell / body split and classes as components/ui/dialog.tsx (plain variant).
      return jsxs(Fragment, {
        children: [
          jsx('div', {
            'data-slot': 'dialog-overlay',
            className: cn('fixed inset-0 z-(--z-modal-backdrop) pointer-events-auto bg-black/22', blurBackdrop && 'backdrop-blur-[0.125rem]', overlayClassName),
            onClick: () => ctx.setOpen(false)
          }, 'o'),
          jsxs('div', {
            role: 'dialog',
            'aria-modal': true,
            'data-slot': 'dialog-content',
            className: cn(
              'fixed left-1/2 top-1/2 z-(--z-modal) pointer-events-auto flex max-h-[var(--dialog-max-h,85vh)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-(--stroke-nous) bg-(--ui-chat-bubble-background) text-[length:var(--conversation-text-font-size)] text-foreground shadow-nous',
              fitContent ? 'w-auto max-w-[92vw]' : 'w-full max-w-lg',
              className
            ),
            ...props,
            children: [
              jsx('div', {
                className: cn('grid min-h-0 grid-cols-[minmax(0,1fr)] gap-[var(--dialog-body-gap,0.75rem)] overflow-y-auto rounded-[inherit] p-[var(--dialog-body-padding,1rem)]', bodyClassName),
                children
              }, 'b'),
              chrome,
              showCloseButton
                ? jsx(Button, {
                    'aria-label': 'Close',
                    'data-slot': 'dialog-close-button',
                    size: 'icon-xs',
                    variant: 'ghost',
                    className: 'absolute right-2.5 top-2.5 z-20 text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground',
                    onClick: () => ctx.setOpen(false),
                    children: jsx(Codicon, { name: 'close' })
                  }, 'x')
                : null
            ]
          }, 'c')
        ]
      })
    }
    return jsx('div', {
      role: 'menu',
      'data-slot': `${prefix.toLowerCase()}-content`,
      className: cn(contentClass, className),
      ...props,
      children
    })
  }
  const Close = ({ asChild, children, ...props }) => {
    const ctx = useContext(Ctx)
    return asChildOr('button', { asChild, ...props, onClick: () => ctx?.setOpen(false), children })
  }
  const Item = ({ className, children, onSelect, onClick, disabled, ...props }) => {
    const ctx = useContext(Ctx)
    return jsx('button', {
      type: 'button',
      role: 'menuitem',
      disabled,
      className: cn('flex w-full items-center gap-2 rounded-[3px] px-2 py-1 text-left text-xs hover:bg-(--ui-row-hover-background)', className),
      onClick: e => {
        onClick?.(e)
        onSelect?.(e)
        ctx?.setOpen(false)
      },
      ...props,
      children
    })
  }
  return { Root, Trigger, Content, Close, Item, Ctx }
}

const DialogParts = makeDisclosure(
  'Dialog',
  'relative grid max-h-[85vh] w-[min(56rem,92vw)] gap-3 overflow-auto rounded-[8px] bg-popover p-5 text-popover-foreground shadow-md',
  { modal: true }
)
export const Dialog = DialogParts.Root
export const DialogTrigger = DialogParts.Trigger
export const DialogContent = DialogParts.Content
export const DialogHeader = ({ className, children }) => jsx('div', { className: cn('grid gap-1', className), children })
export const DialogFooter = ({ className, children }) => jsx('div', { className: cn('flex justify-end gap-2', className), children })
export const DialogTitle = ({ className, children }) => jsx('h2', { className: cn('text-sm font-semibold', className), children })
export const DialogDescription = ({ className, children }) => jsx('p', { className: cn('text-xs text-muted-foreground', className), children })

export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel = 'Confirm', cancelLabel = 'Cancel', onConfirm }) {
  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      children: [
        jsx(DialogTitle, { children: title }, 't'),
        jsx(DialogDescription, { children: description }, 'd'),
        jsxs(
          DialogFooter,
          {
            children: [
              jsx(Button, { variant: 'secondary', onClick: () => onOpenChange?.(false), children: cancelLabel }, 'c'),
              jsx(Button, { onClick: () => onConfirm?.(), children: confirmLabel }, 'o')
            ]
          },
          'f'
        )
      ]
    })
  })
}

const menuClass = 'absolute z-50 mt-1 min-w-32 rounded-[4px] bg-popover p-1 text-popover-foreground shadow-md'
// The default variant of components/ui/popover.tsx. The real content is placed by Radix beside its
// trigger; here `side`, `align` and `sideOffset` place it with inline offsets from the trigger.
const popoverClass =
  'absolute z-50 w-72 rounded-lg p-2 border border-(--ui-stroke-secondary) bg-(--popover-surface) text-popover-foreground backdrop-blur-md [--popover-surface:color-mix(in_srgb,var(--ui-bg-elevated)_92%,transparent)]'
const PopoverParts = makeDisclosure('Popover', popoverClass)
export const Popover = ({ children, ...p }) => jsx(PopoverParts.Root, { ...p, children: jsx('span', { className: 'relative inline-flex', children }) })
export const PopoverTrigger = PopoverParts.Trigger
export function PopoverContent({ side = 'bottom', align = 'center', sideOffset = 6, style, ...props }) {
  const gap = `calc(100% + ${sideOffset}px)`
  const place = {
    ...(side === 'top' ? { bottom: gap } : side === 'left' ? { right: gap } : side === 'right' ? { left: gap } : { top: gap }),
    ...(side === 'top' || side === 'bottom'
      ? align === 'end'
        ? { right: 0 }
        : align === 'start'
          ? { left: 0 }
          : { left: '50%', transform: 'translateX(-50%)' }
      : align === 'end'
        ? { bottom: 0 }
        : { top: 0 })
  }
  return jsx(PopoverParts.Content, { 'data-slot': 'popover-content', 'data-side': side, ...props, style: { ...place, ...style } })
}
const DropdownParts = makeDisclosure('DropdownMenu', menuClass)
export const DropdownMenu = ({ children, ...p }) => jsx(DropdownParts.Root, { ...p, children: jsx('span', { className: 'relative inline-flex', children }) })
export const DropdownMenuTrigger = DropdownParts.Trigger
export const DropdownMenuContent = DropdownParts.Content
export const DropdownMenuItem = DropdownParts.Item
export const DropdownMenuSeparator = () => jsx('div', { role: 'separator', className: 'my-1 h-px bg-(--ui-stroke-tertiary)' })
const ContextParts = makeDisclosure('ContextMenu', menuClass)
export const ContextMenu = ({ children, ...p }) => jsx(ContextParts.Root, { ...p, children: jsx('span', { className: 'relative', style: { display: 'contents' }, children }) })
export const ContextMenuTrigger = ContextParts.Trigger
export const ContextMenuContent = ContextParts.Content
export const ContextMenuItem = ContextParts.Item
export const ContextMenuCheckboxItem = ContextParts.Item
export const ContextMenuSeparator = DropdownMenuSeparator
export const ContextMenuSub = ({ children }) => jsx(Fragment, { children })
export const ContextMenuSubTrigger = ({ children }) => jsx('div', { className: 'px-2 py-1 text-xs', children })
export const ContextMenuSubContent = ({ children }) => jsx('div', { className: 'pl-2', children })

// Tabs
const TabsCtx = createContext(null)
export function Tabs({ value, defaultValue, onValueChange, className, children }) {
  const [current, set] = useControllable(value, defaultValue, onValueChange)
  return jsx(TabsCtx.Provider, { value: { value: current, set }, children: jsx('div', { className, 'data-slot': 'tabs', children }) })
}
export const TabsList = ({ className, children }) => jsx('div', { role: 'tablist', className: cn('inline-flex gap-1', className), children })
export function TabsTrigger({ value, className, children }) {
  const ctx = useContext(TabsCtx)
  return jsx('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': ctx?.value === value,
    onClick: () => ctx?.set(value),
    className: cn('rounded-[3px] px-2 py-0.5 text-xs', ctx?.value === value ? 'bg-(--ui-bg-tertiary) text-foreground' : 'text-muted-foreground', className),
    children
  })
}

// ---------------------------------------------------------------------------------------------
// display

export const Badge = ({ className, variant = 'default', children, ...props }) =>
  jsx('span', {
    'data-slot': 'badge',
    className: cn(
      'inline-flex w-fit shrink-0 items-center gap-1 rounded-[3px] px-1.5 py-0.5 text-[0.65rem] font-medium leading-none whitespace-nowrap',
      variant === 'muted' ? 'bg-muted text-muted-foreground' : variant === 'destructive' ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary',
      className
    ),
    ...props,
    children
  })
export const Kbd = ({ className, children }) => jsx('kbd', { className: cn('rounded-[3px] border px-1 text-[0.65rem] text-muted-foreground', className), children })
export const KbdGroup = ({ className, children }) => jsx('span', { className: cn('inline-flex gap-0.5', className), children })
export const Separator = ({ className, orientation = 'horizontal' }) =>
  jsx('div', { role: 'separator', className: cn(orientation === 'vertical' ? 'w-px self-stretch' : 'h-px w-full', 'bg-(--ui-stroke-tertiary)', className) })
export const Skeleton = ({ className, ...props }) => jsx('div', { className: cn('animate-pulse rounded-[4px] bg-(--ui-bg-tertiary)', className), ...props })
export const ScrollArea = ({ className, children, ...props }) => jsx('div', { 'data-slot': 'scroll-area', className: cn('overflow-auto', className), ...props, children })
export const FadeScroll = ({ className, children, ...props }) => jsx('div', { className: cn('overflow-auto', className), ...props, children })
export const GlyphSpinner = ({ className, ariaLabel }) => jsx(Codicon, { name: 'loading', spinning: true, className, 'aria-label': ariaLabel })
export const Loader = ({ className }) => jsx(Codicon, { name: 'loading', spinning: true, size: '1.25rem', className })
// Same markup and classes as components/ui/log-view.tsx.
export const LogView = ({ className, ...props }) =>
  jsx('div', {
    className: cn(
      'overflow-auto rounded-lg border border-(--ui-stroke-tertiary) px-2.5 py-1.5 font-mono text-[0.6875rem] leading-[1.5] whitespace-pre-wrap break-words text-(--ui-text-tertiary)',
      className
    ),
    'data-selectable-text': 'true',
    ...props
  })
export const DecodeText = ({ text, className, ...props }) => jsx('span', { className, ...props, children: text })
export const StatusDot = ({ tone = 'muted', className, ...props }) =>
  jsx('span', {
    'data-tone': tone,
    className: cn('inline-block size-1.5 rounded-full', tone === 'good' ? 'bg-primary' : tone === 'bad' ? 'bg-destructive' : 'bg-muted-foreground/40', className),
    ...props
  })
export const EmptyState = ({ title, description, icon, action, className }) =>
  jsxs('div', {
    className: cn('grid place-items-center gap-1 p-4 text-center text-xs text-muted-foreground', className),
    children: [icon, title ? jsx('div', { className: 'font-medium text-foreground', children: title }, 't') : null, description, action]
  })
export const ErrorState = ({ title, description, icon, children, className }) =>
  jsxs('div', {
    role: 'alert',
    className: cn('grid gap-1 p-3 text-xs text-destructive', className),
    children: [icon, jsx('div', { className: 'font-medium', children: title }, 't'), description, children]
  })
export const PixelIcon = ({ name, className }) => jsx('span', { 'data-pixel-icon': name, className: cn('inline-block size-[1em]', className) })
export const Streamdown = ({ children, className }) => jsx('div', { className: cn('whitespace-pre-wrap', className), children })
export const MessageTextContent = ({ text, children, className }) => jsx('div', { className: cn('whitespace-pre-wrap', className), children: text ?? children })
// Same markup and classes as ListRow and ToggleRow in app/settings/primitives.tsx.
const LIST_ROW_COLUMNS = '@2xl:grid-cols-[minmax(0,1fr)_minmax(15rem,22rem)]'
export function ListRow({ title, description, hint, action, below, 'data-tour': dataTour, id, wide = false, className }) {
  return jsx('div', {
    className: cn('@container', className),
    'data-setting': '',
    'data-slot': 'settings-row',
    'data-tour': dataTour,
    'data-wide': wide || undefined,
    id,
    children: jsxs('div', {
      className: cn('grid gap-3 py-3', !wide && [LIST_ROW_COLUMNS, '@2xl:items-center']),
      children: [
        jsxs(
          'div',
          {
            className: 'min-w-0',
            children: [
              jsxs(
                'div',
                {
                  className: 'flex items-center justify-between gap-3 text-[length:var(--conversation-text-font-size)] font-medium text-foreground',
                  children: [
                    jsx('span', { className: 'min-w-0', children: title }, 't'),
                    wide && action ? jsx('div', { className: 'flex shrink-0 items-center gap-2', children: action }, 'a') : null
                  ]
                },
                'h'
              ),
              description
                ? jsx(
                    'div',
                    {
                      className:
                        'mt-1 text-[length:var(--conversation-caption-font-size)] leading-(--conversation-caption-line-height) text-(--ui-text-tertiary)',
                      children: description
                    },
                    'd'
                  )
                : null,
              hint ? jsx('div', { className: 'mt-1 block font-mono text-xs text-muted-foreground', children: hint }, 'n') : null,
              below ?? null
            ]
          },
          'l'
        ),
        !wide && action
          ? jsx('div', { className: 'flex min-w-0 flex-wrap items-center gap-2 @2xl:justify-self-end @2xl:justify-end', children: action }, 'r')
          : null
      ]
    })
  })
}
export function ToggleRow({ checked, below, 'data-tour': dataTour, description, disabled, hint, id, info, label, onChange, wide }) {
  return jsx(ListRow, {
    action: jsx(Switch, { 'aria-label': label, checked, disabled, onCheckedChange: on => onChange?.(on) }),
    below,
    'data-tour': dataTour,
    description,
    hint,
    id,
    title: info ? jsxs('span', { className: 'inline-flex items-center gap-1.5', children: [label, info] }) : label,
    wide
  })
}
// Same markup and classes as SettingsContent in app/settings/primitives.tsx, with PAGE_INSET_X from
// app/layout-constants.ts: the box Settings → Plugins renders a plugin's page in.
export function SettingsContent({ children, bare = false }) {
  return jsx('section', {
    className: 'flex min-h-0 flex-1 flex-col overflow-hidden',
    'data-slot': bare ? undefined : 'settings-content',
    children: jsx('div', { className: cn('min-h-0 flex-1 overflow-y-auto', bare ? 'px-5 pb-6' : cn('pb-20', 'px-[clamp(1.25rem,4vw,4rem)]')), children })
  })
}

let clipboardSink = null
export function setClipboardSink(fn) {
  clipboardSink = fn
}
export async function writeClipboardText(text) {
  clipboardSink?.(String(text))
  try {
    await globalThis.navigator?.clipboard?.writeText?.(String(text))
  } catch {
    // headless pages refuse the clipboard; the sink above records the copy
  }
  return true
}

export function CopyButton({ text, label = 'Copy', children, className, disabled, onCopied, showLabel, buttonVariant = 'ghost', buttonSize, title }) {
  const [copied, setCopied] = useState(false)
  return jsx(Tip, {
    label: title ?? label,
    children: jsxs(Button, {
      variant: buttonVariant,
      size: buttonSize || (showLabel || children ? 'xs' : 'icon-xs'),
      disabled,
      className,
      'aria-label': label,
      'data-copy-button': '',
      onClick: async () => {
        const value = typeof text === 'function' ? await text() : text
        if (!value) return
        await writeClipboardText(value)
        setCopied(true)
        onCopied?.()
      },
      children: [jsx(Codicon, { name: copied ? 'check' : 'copy' }, 'i'), showLabel ? label : null, children]
    })
  })
}

// ---------------------------------------------------------------------------------------------
// time and misc helpers

const toMs = v => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : Number(v))
export const fmtDayTime = new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })
export const fmtDateTime = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' })
export function coarseElapsed(deltaMs) {
  const s = Math.max(0, Math.round(deltaMs / 1000))
  if (s < 60) return { unit: 'second', value: s }
  if (s < 3600) return { unit: 'minute', value: Math.round(s / 60) }
  if (s < 86400) return { unit: 'hour', value: Math.round(s / 3600) }
  return { unit: 'day', value: Math.round(s / 86400) }
}
export function relativeTime(targetMs, nowMs = Date.now()) {
  const delta = toMs(targetMs) - nowMs
  const { unit, value } = coarseElapsed(Math.abs(delta))
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(delta < 0 ? -value : value, unit)
}
export function formatAgo(fromMs, labels, nowMs = Date.now()) {
  const { unit, value } = coarseElapsed(nowMs - toMs(fromMs))
  return `${value}${unit[0]} ago`
}
export const compactNumber = n => new Intl.NumberFormat('en', { notation: 'compact' }).format(Number(n) || 0)
export const randomUuid = () =>
  globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16))
export const errorPageText = e => String(e?.message ?? e ?? '')
export const haptic = () => {}
export const openExternalLink = () => {}
export const translateNow = key => key
export const profileColor = name => (name ? 'hsl(10 68% 58%)' : null)
export const profileColorSoft = (c, p = 16) => `color-mix(in srgb, ${c} ${p}%, transparent)`
export const useValue = useStore
export { atom, computed }

// Plugin i18n: ctx.i18n.register(bundles) and usePluginI18n() resolve against English.
const pluginBundles = new Map()
function translate(bundles, key, args) {
  const found = String(key)
    .split('.')
    .reduce((node, part) => node?.[part], bundles?.en)
  if (typeof found === 'function') return found(...args)
  if (typeof found === 'string') return found
  return key
}
export function createPluginI18n(pluginId) {
  return {
    register: bundles => {
      pluginBundles.set(pluginId, bundles)
      return () => pluginBundles.delete(pluginId)
    },
    t: (key, ...args) => translate(pluginBundles.get(pluginId), key, args),
    registerAppLocale: () => () => {}
  }
}
export function usePluginI18n(pluginId) {
  const id = pluginId ?? [...pluginBundles.keys()][0]
  const t = (key, ...args) => translate(pluginBundles.get(id), key, args)
  t.t = t
  return t
}
export function useI18n() {
  return { locale: 'en', t: new Proxy({}, { get: (_, k) => (typeof k === 'string' ? new Proxy({}, { get: (__, k2) => String(k2) }) : undefined) }) }
}

// A small React Query stand-in: enough for useQuery / useMutation driven by ctx.rest.
const queryCache = new Map()
const querySubs = new Set()
const keyOf = k => JSON.stringify(k ?? null)
export const queryClient = {
  getQueryData: k => queryCache.get(keyOf(k))?.data,
  setQueryData: (k, v) => {
    const prev = queryCache.get(keyOf(k))?.data
    queryCache.set(keyOf(k), { data: typeof v === 'function' ? v(prev) : v })
    querySubs.forEach(fn => fn())
  },
  invalidateQueries: () => {
    querySubs.forEach(fn => fn(true))
    return Promise.resolve()
  },
  refetchQueries: () => {
    querySubs.forEach(fn => fn(true))
    return Promise.resolve()
  }
}
export const useQueryClient = () => queryClient
export function useQuery({ queryKey, queryFn, enabled = true, refetchInterval }) {
  const key = keyOf(queryKey)
  const [state, setState] = useState(() => ({ data: queryCache.get(key)?.data, error: null, isLoading: !queryCache.has(key) }))
  const fnRef = useRef(queryFn)
  fnRef.current = queryFn
  const run = async () => {
    try {
      const data = await fnRef.current?.({ queryKey })
      queryCache.set(key, { data })
      setState({ data, error: null, isLoading: false })
    } catch (error) {
      setState(s => ({ ...s, error, isLoading: false }))
    }
  }
  useEffect(() => {
    if (!enabled) return undefined
    run()
    const sub = refetch => (refetch ? run() : setState(s => ({ ...s, data: queryCache.get(key)?.data })))
    querySubs.add(sub)
    const timer = refetchInterval ? setInterval(run, refetchInterval) : null
    return () => {
      querySubs.delete(sub)
      if (timer) clearInterval(timer)
    }
  }, [key, enabled, refetchInterval])
  return { ...state, isError: Boolean(state.error), isSuccess: state.data !== undefined, refetch: run }
}
export function useMutation({ mutationFn, onSuccess, onError, onSettled }) {
  const [state, setState] = useState({ isPending: false, data: undefined, error: null })
  const mutateAsync = async vars => {
    setState({ isPending: true, data: undefined, error: null })
    try {
      const data = await mutationFn(vars)
      setState({ isPending: false, data, error: null })
      onSuccess?.(data, vars)
      onSettled?.(data, null, vars)
      return data
    } catch (error) {
      setState({ isPending: false, data: undefined, error })
      onError?.(error, vars)
      onSettled?.(undefined, error, vars)
      throw error
    }
  }
  return { ...state, mutateAsync, mutate: vars => void mutateAsync(vars).catch(() => {}), isError: Boolean(state.error) }
}

// ---------------------------------------------------------------------------------------------
// the namespace

const MODELLED = {
  cn, Codicon, DisclosureCaret, Tip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, icons,
  Button, RowButton, Input, Textarea, SearchField, SegmentedControl, Switch, Checkbox,
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, ConfirmDialog,
  Popover, PopoverContent, PopoverTrigger, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
  ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
  Tabs, TabsList, TabsTrigger, Badge, Kbd, KbdGroup, Separator, Skeleton, ScrollArea, FadeScroll, GlyphSpinner, Loader, LogView,
  DecodeText, StatusDot, EmptyState, ErrorState, PixelIcon, Streamdown, MessageTextContent, ListRow, ToggleRow, CopyButton,
  writeClipboardText, fmtDayTime, fmtDateTime, coarseElapsed, relativeTime, formatAgo, compactNumber, randomUuid, errorPageText,
  haptic, openExternalLink, translateNow, profileColor, profileColorSoft, useValue, atom, computed, usePluginI18n, useI18n,
  queryClient, useQueryClient, useQuery, useMutation
}

// `exportNames` and `constants` come from sdk-surface.mjs; `extra` adds environment parts
// (host, captureGatewayFileDownload). `onStub(name)` hears every use of an unmodelled name.
export function buildNamespace({ exportNames, constants, extra = {}, onStub = () => {} }) {
  const ns = {}
  for (const name of exportNames) {
    if (name in extra) ns[name] = extra[name]
    else if (name in MODELLED) ns[name] = MODELLED[name]
    else if (name in constants) ns[name] = constants[name]
    else if (/^[A-Z][A-Z0-9_]*$/.test(name)) ns[name] = `__unmodelled_${name}`
    else {
      const stub = function (...args) {
        onStub(name)
        const first = args[0]
        return first && typeof first === 'object' && 'children' in first ? first.children ?? null : undefined
      }
      Object.defineProperty(stub, 'name', { value: name })
      stub.displayName = `Unmodelled(${name})`
      ns[name] = stub
    }
  }
  return ns
}

export const modelledNames = Object.keys(MODELLED)
