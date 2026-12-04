// Setup
export { UiProvider, type UiProviderProps } from './ui-provider.js';
export { useDensity, type Density } from './density.js';
export { cn } from './cn.js';

// Page layout
export { AppShell, type AppShellProps, type UserMenu } from './app-shell.js';
export { SideNav, useNavGroups, type SideNavProps } from './side-nav.js';
export { TabNav, type TabLink, type TabNavProps } from './tab-nav.js';
export {
  checkNav,
  currentNavPage,
  isNavGroup,
  matchRoute,
  navEntries,
  navTabs,
  type NavEntry,
  type NavGroup,
  type NavItem,
  type NavPage,
  type NavSection,
  type NavTab,
} from './nav-tree.js';
export { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
export { LegalFooter } from './legal-footer.js';
export { LEGAL_LINKS, type LegalPath } from './legal-links.js';
export { LegalPage, LEGAL_PAGE_NAMES, type LegalPageName } from './legal-pages.js';
export { PageHeader, type PageHeaderProps } from './page-header.js';
export { Card, type CardProps } from './card.js';
export { PracticeNotice, type PracticeNoticeProps, type ProviderMode } from './practice-notice.js';
export { TextLink, type LinkComponent, type LinkProps } from './link.js';

// Status and progress
export { Badge, BADGE_TONES, type BadgeProps, type BadgeTone } from './badge.js';
export { CONTACT_LABEL } from '@aptura/domain';
export {
  StatusBadge,
  applicationStatusMeta,
  type Audience,
  type StatusBadgeProps,
  type StatusMeta,
} from './status-badge.js';
export { StepProgress, type ProgressStep, type StepProgressProps } from './step-progress.js';
export { Timeline, type TimelineEntry, type TimelineProps } from './timeline.js';

// Empty, error and loading
export {
  CardSkeleton,
  EmptyState,
  ErrorState,
  Loading,
  Skeleton,
  TextSkeleton,
  type EmptyStateProps,
  type ErrorStateProps,
  type LoadingProps,
} from './feedback.js';

// Data
export {
  DataTable,
  type DataTableColumn,
  type DataTableLoadMore,
  type DataTablePagination,
  type DataTableProps,
  type SortState,
} from './data-table.js';
export {
  formatShowing,
  useCursorQuery,
  type CursorPage,
  type CursorQuery,
  type CursorTotal,
  type UseCursorQueryOptions,
} from './use-cursor-query.js';
export { cursorBarProps, cursorTableProps } from './cursor-table.js';
export {
  SEARCH_DEBOUNCE_MS,
  useDebouncedValue,
  useTableParams,
  windowUrlParams,
  type TableParams,
  type UrlParamsAdapter,
} from './use-table-params.js';
export {
  FilterChips,
  LoadMoreBar,
  TableToolbar,
  type FilterChipOption,
  type FilterChipsProps,
  type LoadMoreBarProps,
  type TableToolbarProps,
} from './table-toolbar.js';

// Buttons and forms
export {
  Button,
  ButtonLink,
  IconButton,
  type ButtonLinkProps,
  type ButtonProps,
  type IconButtonProps,
} from './button.js';
export { ActionRow, type ActionRowProps } from './action-row.js';
export { Form, type FormProps } from './form.js';
export { Field, type FieldProps } from './field.js';
export { Input, Select, Textarea, type SelectOption, type SelectProps } from './input.js';
export {
  Checkbox,
  RadioGroup,
  type CheckboxProps,
  type RadioGroupProps,
  type RadioOption,
} from './choice.js';
export { FilePicker, type FilePickerProps } from './file-picker.js';

// Overlays and messages
export { Dialog, type DialogProps } from './dialog.js';
export { ConfirmDialog, type ConfirmDialogProps, type ConfirmReason } from './confirm-dialog.js';
export { DropdownMenu, type DropdownMenuProps, type MenuItem } from './dropdown-menu.js';
export { Tabs, type TabItem, type TabsProps } from './tabs.js';
export { Tooltip, type TooltipProps } from './tooltip.js';
export { useToast, type ToastMessage, type ToastTone } from './toast.js';

// Formatting
export {
  formatDate,
  formatDateTime,
  formatFileSize,
  formatMoney,
  formatRelativeTime,
  type DateOptions,
  type Instant,
} from './format.js';
export {
  formatAmount,
  formatPay,
  payDefaultFromListing,
  payoutMethodSummary,
  type JobPay,
  type OfferPay,
  type PayDefault,
} from '@aptura/domain';
// Rubric checks and agreement maths, so the ops rubric editor and eval page
// show the same results the API enforces.
export {
  blankLevels,
  calibrationReport,
  cohensKappa,
  judgeTrust,
  RUBRIC_LIMITS,
  scoreRubric,
  validateRubric,
  type CalibrationInput,
  type CalibrationReport,
  type RubricAnchor,
  type RubricCheck,
  type RubricContent,
  type RubricCriterion,
  type RubricGate,
  type RubricIssue,
} from '@aptura/domain';
