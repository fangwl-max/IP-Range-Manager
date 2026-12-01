import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useUrlTab } from '../hooks/useUrlTab';
import {
  Card,
  Table,
  Button,
  Space,
  Typography,
  Alert,
  Modal,
  Spin,
  Tag,
  Tabs,
  Select,
  Statistic,
  Row,
  Col,
  Badge,
  Tooltip,
  Divider,
  message,
  Popconfirm,
  Input,
  InputNumber,
} from 'antd';
import {
  ReloadOutlined,
  DollarOutlined,
  CloudServerOutlined,
  WarningOutlined,
  ClockCircleOutlined,
  SyncOutlined,
  MailOutlined,
  EditOutlined,
  CheckOutlined,
  CloseOutlined,
  CheckCircleOutlined,
  SearchOutlined,
  CopyOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { RENEWAL_STATUS_OPTIONS, RENEWAL_STATUS_DISPLAY } from '../types';

const { Title } = Typography;

interface ServicesMeta {
  current_page: number;
  last_page: number;
  per_page: number;
  total: number;
}

const REGISTRY_COLORS: Record<string, string> = {
  arin: 'blue', ripencc: 'purple', apnic: 'cyan', afrinic: 'orange', lacnic: 'green',
};

const STATUS_COLORS: Record<string, string> = {
  active: 'green', terminated: 'red', cancelled: 'red', pending: 'blue', suspended: 'orange',
};

const LOA_STATUS_COLORS: Record<string, string> = {
  active: 'green', pending: 'blue', cancelled: 'red', expired: 'orange',
};

/** 根据供应商判断是否需要加 4% 手续费（仅 IPXO 供应商） */
const calcFee = (amount: number | null | undefined, supplier?: string): number => {
  if (amount == null) return 0;
  const isIpxo = !supplier || supplier.trim().toLowerCase() === 'ipxo';
  return isIpxo ? Number(amount) * 1.04 : Number(amount);
};
const fmtFee = (amount: number | null | undefined, supplier?: string): string => {
  if (amount == null) return '-';
  return '$' + calcFee(amount, supplier).toFixed(2);
};

interface IPXOBillingProps {
  tab?: 'upcoming' | 'services' | 'invoices';
}

const SERVICES_CACHE_KEY = 'ipxo-services-cache';
const INVOICES_CACHE_KEY = 'ipxo-invoices-cache';

function readCache(key: string): { data: any[]; meta: any; cachedAt: string } | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.data && parsed?.cachedAt) return parsed;
    return null;
  } catch { return null; }
}

function writeCache(key: string, data: any[], meta: any, cachedAt?: string) {
  try {
    localStorage.setItem(key, JSON.stringify({ data, meta, cachedAt: cachedAt || new Date().toISOString() }));
  } catch { /* 存储满时静默忽略 */ }
}

const IPXOBilling: React.FC<IPXOBillingProps> = ({ tab: forcedTab }) => {
  // 发票
  const [invoices, setInvoices] = useState<any[]>([]);
  const [invoicesLoading, setInvoicesLoading] = useState(false);
  const [invoicesMeta, setInvoicesMeta] = useState<{ total: number }>({ total: 0 });

  // 活跃服务
  const [services, setServices] = useState<any[]>([]);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [servicesMeta, setServicesMeta] = useState<ServicesMeta>({ current_page: 1, last_page: 1, per_page: 9999, total: 0 });
  const [servicesStatus, setServicesStatus] = useState<string>('active');
  // 已租用IP - 搜索 / ASN筛选 / 行选择
  const [servicesSearch, setServicesSearch] = useState('');
  const [servicesAsnFilter, setServicesAsnFilter] = useState<'all' | 'no_asn' | 'specific'>('all');
  const [servicesAsnValue, setServicesAsnValue] = useState('');
  const [servicesSelectedKeys, setServicesSelectedKeys] = useState<string[]>([]);
  const [servicesTableFilters, setServicesTableFilters] = useState<Record<string, string[]>>({});
  const [servicesTableKey, setServicesTableKey] = useState(0);
  const [refreshingUuids, setRefreshingUuids] = useState<Set<string>>(new Set());
  const [refreshSelectedLoading, setRefreshSelectedLoading] = useState(false);
  // 设置 ASN 弹窗
  const [setAsnVisible, setSetAsnVisible] = useState(false);
  const [setAsnLoading, setSetAsnLoading] = useState(false);
  const [setAsnNumber, setSetAsnNumber] = useState<number | null>(null);
  const [setAsnCompany, setSetAsnCompany] = useState('');
  // 取消 ASN 弹窗
  const [removeAsnVisible, setRemoveAsnVisible] = useState(false);
  const [removeAsnLoading, setRemoveAsnLoading] = useState(false);
  const [removeAsnResults, setRemoveAsnResults] = useState<{ subnet: string; asn: number; status: 'pending' | 'ok' | 'err'; msg?: string }[]>([]);
  // 取消续费弹窗
  const [cancelVisible, setCancelVisible] = useState(false);
  const [cancelLoading, setCancelLoading] = useState(false);
  const [cancelType, setCancelType] = useState<'end_of_period' | 'immediate'>('end_of_period');
  const [cancelReason, setCancelReason] = useState('End of project');
  const [cancelUseAgain, setCancelUseAgain] = useState(true);

  // 近期续费
  const [upcoming, setUpcoming] = useState<any[]>([]);
  const [upcomingLoading, setUpcomingLoading] = useState(false);
  const [upcomingDays, setUpcomingDays] = useState(14);

  // 已续费 IP 段（过往已续费，默认近 3 天）
  const [renewed, setRenewed] = useState<any[]>([]);
  const [renewedLoading, setRenewedLoading] = useState(false);
  const [renewedDays, setRenewedDays] = useState(3);
  const [renewedSupplierFilter, setRenewedSupplierFilter] = useState<string>('IPXO');
  // 用于取消进行中的 renewed 请求，防止竞态导致旧数据覆盖新数据
  const renewedAbortRef = useRef<AbortController | null>(null);

  // 行内编辑状态（续费状态 & 备注）
  const [editingRenewalSegment, setEditingRenewalSegment] = useState<string | null>(null);
  const [editingRemarkSegment, setEditingRemarkSegment] = useState<string | null>(null);
  const [editingRemarkValue, setEditingRemarkValue] = useState('');

  // 同步
  const [syncPreviewVisible, setSyncPreviewVisible] = useState(false);
  const [syncPreviewLoading, setSyncPreviewLoading] = useState(false);
  const [syncExecuting, setSyncExecuting] = useState(false);
  const [syncPreview, setSyncPreview] = useState<any>(null);
  const [syncMode, setSyncMode] = useState<'all' | 'add_only' | 'status_only'>('all');

  // 发送邮件提醒
  const [notifySending, setNotifySending] = useState(false);

  // 已租用IP → 同步到IP管理
  const [leasedSyncLoading, setLeasedSyncLoading] = useState(false);
  const [leasedSyncExecuting, setLeasedSyncExecuting] = useState(false);
  const [leasedSyncVisible, setLeasedSyncVisible] = useState(false);
  const [leasedSyncPreview, setLeasedSyncPreview] = useState<any>(null);

  // 近期续费 - 批量编辑续费状态
  const [upcomingSelectedKeys, setUpcomingSelectedKeys] = useState<string[]>([]);
  const [batchStatusSetting, setBatchStatusSetting] = useState(false);
  // 行内设置状态中
  const [inlineSaving, setInlineSaving] = useState(false);

  // 发票同步
  const [invoiceSyncing, setInvoiceSyncing] = useState(false);

  // 缓存状态
  const [cacheStatus, setCacheStatus] = useState<any>(null);
  const [cacheRefreshing, setCacheRefreshing] = useState(false);
  const [servicesCachedAt, setServicesCachedAt] = useState('');
  const [invoicesCachedAt, setInvoicesCachedAt] = useState('');

  const [activeTab, setActiveTab] = useUrlTab(1, ['upcoming', 'services', 'invoices'] as const, 'upcoming');

  // 同步发票（全量从 IPXO API 拉取，约数秒）
  const handleInvoiceSync = async () => {
    setInvoiceSyncing(true);
    message.loading({ content: '正在从 IPXO 同步发票数据...', key: 'invoice-sync', duration: 120 });
    try {
      const res = await fetch('/api/ipxo/invoices', { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        message.success({ content: json.message, key: 'invoice-sync', duration: 4 });
        loadCacheStatus();
        loadInvoices(true);
      } else {
        message.error({ content: '同步失败: ' + (json.message || '未知错误'), key: 'invoice-sync', duration: 4 });
      }
    } catch (e: any) {
      message.error({ content: '同步失败: ' + e.message, key: 'invoice-sync', duration: 4 });
    } finally {
      setInvoiceSyncing(false);
    }
  };

  // 加载发票
  const loadInvoices = useCallback(async (saveToCache = false) => {
    setInvoicesLoading(true);
    try {
      const res = await fetch('/api/ipxo/invoices');
      const json = await res.json();
      if (json.success) {
        const raw = json.data;
        const list = Array.isArray(raw) ? raw : raw?.data ?? raw?.items ?? raw?.invoices ?? [];
        const meta = { total: raw?.meta?.total ?? list.length };
        setInvoices(list);
        setInvoicesMeta(meta);
        if (saveToCache) {
          const serverCachedAt = json.cachedAt || new Date().toISOString();
          writeCache(INVOICES_CACHE_KEY, list, meta, serverCachedAt);
          setInvoicesCachedAt(serverCachedAt);
        }
      } else {
        message.error('获取发票失败: ' + (json.message || '未知错误'));
      }
    } catch (e: any) {
      message.error('获取发票失败: ' + e.message);
    } finally {
      setInvoicesLoading(false);
    }
  }, []);

  // 加载全量服务数据（不传任何过滤参数，全部在客户端过滤）
  const loadServices = useCallback(async (saveToCache = false) => {
    setServicesLoading(true);
    try {
      const params = new URLSearchParams({ status: 'active', page: '1', per_page: '9999' });
      const res = await fetch(`/api/ipxo/services?${params}`);
      const json = await res.json();
      if (json.success) {
        const raw = json.data;
        const list = Array.isArray(raw) ? raw : raw?.data ?? [];
        const meta = { current_page: 1, last_page: 1, per_page: 9999, total: list.length };
        setServices(list);
        setServicesMeta(meta);
        if (saveToCache) {
          const serverCachedAt = json.cachedAt || new Date().toISOString();
          writeCache(SERVICES_CACHE_KEY, list, meta, serverCachedAt);
          setServicesCachedAt(serverCachedAt);
        }
      } else {
        message.error('获取服务列表失败: ' + (json.message || '未知错误'));
      }
    } catch (e: any) {
      message.error('获取服务列表失败: ' + e.message);
    } finally {
      setServicesLoading(false);
    }
  }, []);

  // 加载缓存状态
  const loadCacheStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/ipxo/cache/status');
      const json = await res.json();
      if (json.success) setCacheStatus(json);
    } catch { /* 静默 */ }
  }, []);

  // 刷新缓存（全量拉取）
  const handleCacheRefresh = async () => {
    setCacheRefreshing(true);
    message.loading({ content: '正在全量拉取 IPXO 数据，约需 60 秒...', key: 'cache', duration: 120 });
    try {
      const res = await fetch('/api/ipxo/cache/refresh', { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        message.success({ content: json.message, key: 'cache', duration: 4 });
        loadCacheStatus();
        loadInvoices(true);
        loadServices(true);
        loadUpcoming(upcomingDays);
      } else {
        message.error({ content: '缓存刷新失败: ' + (json.message || '未知错误'), key: 'cache', duration: 4 });
      }
    } catch (e: any) {
      message.error({ content: '缓存刷新失败: ' + e.message, key: 'cache', duration: 4 });
    } finally {
      setCacheRefreshing(false);
    }
  };

  // 发送邮件提醒（传递近期续费数据 + 已续费数据，内容与近期续费页保持一致）
  const handleSendNotify = async () => {
    setNotifySending(true);
    try {
      const res = await fetch('/api/notify/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: upcoming, renewedItems: renewed }),
      });
      const json = await res.json();
      if (json.success) {
        message.success(json.message);
      } else {
        message.error('发送失败: ' + json.message);
      }
    } catch (e: any) {
      message.error('发送失败: ' + e.message);
    } finally {
      setNotifySending(false);
    }
  };

  // 已租用IP → 同步到IP管理：预览
  const handleLeasedSyncPreview = async () => {
    setLeasedSyncLoading(true);
    setLeasedSyncPreview(null);
    setLeasedSyncVisible(true);
    try {
      const res = await fetch('/api/ipxo/services/sync-leased');
      const json = await res.json();
      if (json.success) {
        setLeasedSyncPreview(json);
      } else {
        message.error('预览失败: ' + json.message);
        setLeasedSyncVisible(false);
      }
    } catch (e: any) {
      message.error('预览失败: ' + e.message);
      setLeasedSyncVisible(false);
    } finally {
      setLeasedSyncLoading(false);
    }
  };

  // 已租用IP → 同步到IP管理：执行
  const handleLeasedSyncExecute = async () => {
    setLeasedSyncExecuting(true);
    try {
      const res = await fetch('/api/ipxo/services/sync-leased', { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        message.success(json.message);
        setLeasedSyncVisible(false);
        setLeasedSyncPreview(null);
      } else {
        message.error('同步失败: ' + json.message);
      }
    } catch (e: any) {
      message.error('同步失败: ' + e.message);
    } finally {
      setLeasedSyncExecuting(false);
    }
  };

  // 加载已续费 IP 段
  const loadRenewed = useCallback(async (days: number) => {
    // 取消上一个未完成的请求
    if (renewedAbortRef.current) renewedAbortRef.current.abort();
    const controller = new AbortController();
    renewedAbortRef.current = controller;
    setRenewedLoading(true);
    try {
      const res = await fetch(`/api/ipxo/services/renewed?days=${days}`, { signal: controller.signal });
      const json = await res.json();
      if (json.success) {
        // 按 IP 段去重，防止竞态或数据异常导致重复显示
        const data: any[] = json.data ?? [];
        const seen = new Set<string>();
        const deduped = data.filter(item => {
          const bs = item.billing_service;
          const key = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        setRenewed(deduped);
      }
    } catch (e: any) {
      if (e.name === 'AbortError') return; // 被取消，忽略
    } finally {
      setRenewedLoading(false);
    }
  }, []);

  // 批量设置近期续费 IP 段的续费状态（写独立状态文件）
  const handleBatchSetStatus = async (newStatus: string) => {
    if (upcomingSelectedKeys.length === 0) return;
    setBatchStatusSetting(true);
    try {
      const res = await fetch('/api/ipxo/upcoming/set-renewal-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segments: upcomingSelectedKeys, renewalStatus: newStatus }),
      });
      const json = await res.json();
      if (json.success) {
        message.success(`已更新 ${upcomingSelectedKeys.length} 个 IP 段的续费状态`);
        setUpcomingSelectedKeys([]);
        loadUpcoming(upcomingDays);
        loadRenewed(renewedDays);
      } else {
        message.error('更新失败: ' + json.message);
      }
    } catch (e: any) {
      message.error('更新失败: ' + e.message);
    } finally {
      setBatchStatusSetting(false);
    }
  };

  // 行内设置单个 IP 段的续费状态
  const handleInlineSetStatus = async (segment: string, newStatus: string) => {
    setInlineSaving(true);
    try {
      const res = await fetch('/api/ipxo/upcoming/set-renewal-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segments: [segment], renewalStatus: newStatus }),
      });
      const json = await res.json();
      if (json.success) {
        setUpcoming(prev => prev.map(item => {
          const bs = item.billing_service || {};
          const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          if (seg === segment) return { ...item, _localRenewalStatus: newStatus };
          return item;
        }));
        loadRenewed(renewedDays);
      } else {
        message.error('更新失败: ' + json.message);
      }
    } catch (e: any) {
      message.error('更新失败: ' + e.message);
    } finally {
      setInlineSaving(false);
      setEditingRenewalSegment(null);
    }
  };

  // 行内设置单个 IP 段的备注
  const handleInlineSetRemark = async (segment: string, remark: string) => {
    setInlineSaving(true);
    try {
      const res = await fetch('/api/ipxo/upcoming/set-remark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ segment, remark }),
      });
      const json = await res.json();
      if (json.success) {
        setUpcoming(prev => prev.map(item => {
          const bs = item.billing_service || {};
          const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          if (seg === segment) return { ...item, _localRemark: remark };
          return item;
        }));
        setRenewed(prev => prev.map(item => {
          const bs = item.billing_service || {};
          const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          if (seg === segment) return { ...item, _localRemark: remark };
          return item;
        }));
      } else {
        message.error('备注更新失败: ' + json.message);
      }
    } catch (e: any) {
      message.error('备注更新失败: ' + e.message);
    } finally {
      setInlineSaving(false);
      setEditingRemarkSegment(null);
    }
  };

  // 同步预览
  const handleSyncPreview = async (mode: 'all' | 'add_only' | 'status_only' = 'all') => {
    setSyncMode(mode);
    setSyncPreviewLoading(true);
    setSyncPreview(null);
    setSyncPreviewVisible(true);
    try {
      const res = await fetch(`/api/ipxo/sync?mode=${mode}`);
      const json = await res.json();
      if (json.success) {
        setSyncPreview(json);
      } else {
        message.error('获取同步预览失败: ' + (json.message || '未知错误'));
        setSyncPreviewVisible(false);
      }
    } catch (e: any) {
      message.error('获取同步预览失败: ' + e.message);
      setSyncPreviewVisible(false);
    } finally {
      setSyncPreviewLoading(false);
    }
  };

  // 执行同步
  const handleSyncExecute = async () => {
    setSyncExecuting(true);
    try {
      const res = await fetch(`/api/ipxo/sync?mode=${syncMode}`, { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        message.success(json.message || '同步完成');
        setSyncPreviewVisible(false);
        setSyncPreview(null);
      } else {
        message.error('同步失败: ' + (json.message || '未知错误'));
      }
    } catch (e: any) {
      message.error('同步失败: ' + e.message);
    } finally {
      setSyncExecuting(false);
    }
  };

  // 加载近期续费
  const loadUpcoming = useCallback(async (days: number) => {
    setUpcomingLoading(true);
    try {
      const res = await fetch(`/api/ipxo/services/upcoming?days=${days}`);
      const json = await res.json();
      if (json.success) {
        setUpcoming(json.data ?? []);
      } else {
        message.error('获取近期续费失败: ' + (json.message || '未知错误'));
      }
    } catch (e: any) {
      message.error('获取近期续费失败: ' + e.message);
    } finally {
      setUpcomingLoading(false);
    }
  }, []);

  useEffect(() => {
    loadCacheStatus();
    if (!forcedTab || forcedTab === 'upcoming') {
      loadUpcoming(upcomingDays);
      loadRenewed(renewedDays);
    }
    if (forcedTab === 'services') {
      const cached = readCache(SERVICES_CACHE_KEY);
      if (cached) {
        setServices(cached.data);
        setServicesMeta(cached.meta);
        setServicesCachedAt(cached.cachedAt);
        // 异步比对：如果服务端缓存比 localStorage 缓存更新，则重新拉取
        fetch('/api/ipxo/cache/status').then(r => r.json()).then(json => {
          if (json.success && json.cachedAt && cached.cachedAt) {
            const serverTime = new Date(json.cachedAt).getTime();
            const localTime = new Date(cached.cachedAt).getTime();
            if (serverTime > localTime) {
              loadServices(true);
            }
          }
        }).catch(() => {});
      } else {
        loadServices(true);
      }
    }
    if (forcedTab === 'invoices') {
      const cached = readCache(INVOICES_CACHE_KEY);
      if (cached) {
        setInvoices(cached.data);
        setInvoicesMeta(cached.meta);
        setInvoicesCachedAt(cached.cachedAt);
        fetch('/api/ipxo/cache/status').then(r => r.json()).then(json => {
          if (json.success && json.cachedAt && cached.cachedAt) {
            const serverTime = new Date(json.cachedAt).getTime();
            const localTime = new Date(cached.cachedAt).getTime();
            if (serverTime > localTime) {
              loadInvoices(true);
            }
          }
        }).catch(() => {});
      } else {
        loadInvoices(true);
      }
    }
  }, []); // eslint-disable-line

  const handleServicesSearch = () => { /* 搜索已改为客户端过滤，state 更新自动触发 */ };

  // 所有过滤均在客户端进行，无需重新请求 API
  // 仅处理搜索和 ASN 过滤；RIR / 续费状态由表格列的 onFilter 内部处理
  const filteredServices = useMemo(() => {
    let result = services;
    if (servicesSearch.trim()) {
      const terms = servicesSearch.trim().split(/[\s,]+/).filter(Boolean).map(t => t.toLowerCase());
      result = result.filter(r => {
        const subnet = `${r.billing_service?.address || ''}/${r.billing_service?.cidr ?? ''}`.toLowerCase();
        return terms.some(t => subnet.includes(t));
      });
    }
    if (servicesAsnFilter === 'no_asn') {
      result = result.filter(r => !Array.isArray(r.loa) || r.loa.length === 0);
    } else if (servicesAsnFilter === 'specific' && servicesAsnValue.trim()) {
      const asnNum = servicesAsnValue.trim().replace(/^AS/i, '').trim();
      result = result.filter(r => {
        const loas: any[] = Array.isArray(r.loa) ? r.loa : [];
        return loas.some((l: any) => String(l.asn) === asnNum);
      });
    }
    return result;
  }, [services, servicesSearch, servicesAsnFilter, servicesAsnValue]);

  // 设置 ASN 提交
  const handleSetAsnSubmit = async () => {
    if (!setAsnNumber) { message.warning('请输入 ASN 号码'); return; }
    const selected = services.filter(r => {
      const key = r.billing_service?.uuid || r.market_service?.uuid;
      return servicesSelectedKeys.includes(key);
    });
    const subnets = selected.map(r => {
      const bs = r.billing_service || {};
      return `${bs.address}/${bs.cidr}`;
    }).filter(Boolean);
    if (!subnets.length) { message.warning('无有效 IP 段'); return; }

    setSetAsnLoading(true);
    try {
      const res = await fetch('/api/ipxo/loa/add-to-cart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asn: setAsnNumber, subnets, companyName: setAsnCompany }),
      });
      const json = await res.json();
      if (json.success) {
        message.success(json.message || '已加入购物车，请前往 IPXO 平台完成支付');
        setSetAsnVisible(false);
        setServicesSelectedKeys([]);
      } else {
        message.error(json.message || '设置 ASN 失败');
      }
    } catch (e: any) {
      message.error('请求失败: ' + e.message);
    } finally {
      setSetAsnLoading(false);
    }
  };

  // 取消 ASN 提交
  const handleRemoveAsnSubmit = async () => {
    setRemoveAsnLoading(true);
    const selected = services.filter(r =>
      servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid) &&
      Array.isArray(r.loa) && r.loa.length > 0
    );
    const results: typeof removeAsnResults = [];
    for (const svc of selected) {
      const serviceUuid = svc.market_service?.uuid;
      const subnet = `${svc.billing_service?.address}/${svc.billing_service?.cidr}`;
      for (const loa of (svc.loa as any[])) {
        try {
          const res = await fetch('/api/ipxo/loa/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serviceUuid, loaUuid: loa.uuid, subnet }),
          });
          const json = await res.json();
          results.push({ subnet, asn: loa.asn, status: json.success ? 'ok' : 'err', msg: json.message });
        } catch (e: any) {
          results.push({ subnet, asn: loa.asn, status: 'err', msg: e.message });
        }
      }
    }
    setRemoveAsnResults(results);
    setRemoveAsnLoading(false);
    const okCount = results.filter(r => r.status === 'ok').length;
    const errCount = results.filter(r => r.status === 'err').length;
    if (errCount === 0) {
      message.success(`已移除 ${okCount} 条 LOA 授权`);
      setRemoveAsnVisible(false);
      loadServices(false);
    } else {
      message.warning(`${okCount} 条成功，${errCount} 条失败，见弹窗详情`);
    }
  };

  // 刷新选中 IP 段（从 IPXO API 拉取最新数据并更新缓存）
  const refreshSelectedServices = useCallback(async (uuids: string[], opts?: { silent?: boolean }) => {
    if (!uuids.length) return;
    setRefreshingUuids(prev => { const next = new Set(prev); uuids.forEach(u => next.add(u)); return next; });
    try {
      const res = await fetch('/api/ipxo/services/refresh-selected', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uuids }),
      });
      const json = await res.json();
      if (json.success) {
        await loadServices(true);
        if (!opts?.silent) message.success(`已刷新 ${json.updated} 个 IP 段`);
      } else if (!opts?.silent) {
        message.error('刷新失败: ' + (json.message || '未知错误'));
      }
    } catch (e: any) {
      if (!opts?.silent) message.error('刷新请求失败: ' + e.message);
    } finally {
      setRefreshingUuids(prev => { const next = new Set(prev); uuids.forEach(u => next.delete(u)); return next; });
    }
  }, [loadServices]);

  // 取消续费提交
  const handleCancelSubmit = async () => {
    const selected = services.filter(r => {
      const key = r.billing_service?.uuid || r.market_service?.uuid;
      return servicesSelectedKeys.includes(key);
    });
    const serviceList = selected.map(r => ({
      billingUuid: r.billing_service?.uuid || '',
      marketUuid: r.market_service?.uuid || '',
      ecommerceSubscriptionUuid: r.ecommerce_subscription_uuid || r.billing_service?.ecommerce_subscription_uuid || '',
      subnet: `${r.billing_service?.address || ''}/${r.billing_service?.cidr ?? ''}`,
    }));
    if (!serviceList.length) { message.warning('无有效服务'); return; }

    setCancelLoading(true);
    try {
      const res = await fetch('/api/ipxo/services/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ services: serviceList, type: cancelType, reason: cancelReason, useAgain: cancelUseAgain }),
      });
      const json = await res.json();
      if (json.success) {
        const successCount = json.results?.filter((r: any) => r.ok).length || 0;
        const failCount = json.results?.filter((r: any) => !r.ok).length || 0;
        if (failCount === 0) {
          message.success(`全部 ${successCount} 个 IP 段取消续费成功`);
        } else {
          message.warning(`${successCount} 个成功，${failCount} 个失败`);
          const failMsgs = json.results?.filter((r: any) => !r.ok).map((r: any) => `${r.subnet}: ${r.message}`).join('\n');
          if (failMsgs) Modal.error({ title: '部分取消失败', content: <pre style={{ fontSize: 12, maxHeight: 300, overflow: 'auto' }}>{failMsgs}</pre> });
        }
        setCancelVisible(false);
        setServicesSelectedKeys([]);
        const okUuids = (json.results || []).filter((r: any) => r.ok).map((r: any) => r.billingUuid).filter(Boolean);
        if (okUuids.length) {
          refreshSelectedServices(okUuids, { silent: true });
        } else {
          loadServices();
        }
      } else {
        message.error(json.message || '取消续费失败');
      }
    } catch (e: any) {
      message.error('请求失败: ' + e.message);
    } finally {
      setCancelLoading(false);
    }
  };

  // 发票列
  const invoiceColumns = [
    {
      title: '发票编号',
      dataIndex: 'invoice_number',
      key: 'invoice_number',
      render: (v: string, r: any) => v || r.id || r.uuid || '-',
    },
    {
      title: '日期',
      dataIndex: 'date',
      key: 'date',
      render: (v: any, r: any) => {
        const val = v || r.created_at;
        if (!val) return '-';
        return typeof val === 'number' ? dayjs.unix(val).format('YYYY-MM-DD') : dayjs(val).format('YYYY-MM-DD');
      },
      sorter: (a: any, b: any) => (a.date ?? 0) - (b.date ?? 0),
    },
    {
      title: '金额',
      key: 'total',
      align: 'right' as const,
      render: (_: any, r: any) => {
        const amount = r.subtotal_with_taxes ?? r.total ?? r.amount;
        const currency = r.currency || 'USD';
        return amount != null ? `${currency} ${Number(amount).toFixed(2)}` : '-';
      },
      sorter: (a: any, b: any) =>
        (a.subtotal_with_taxes ?? a.total ?? 0) - (b.subtotal_with_taxes ?? b.total ?? 0),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      render: (v: string) => {
        if (!v) return '-';
        const colorMap: Record<string, string> = { paid: 'green', unpaid: 'orange', overdue: 'red', pending: 'blue', refunded: 'cyan', cancelled: 'default' };
        return <Tag color={colorMap[v.toLowerCase()] || 'default'}>{v}</Tag>;
      },
    },
    {
      title: '到期日',
      dataIndex: 'date_due',
      key: 'date_due',
      render: (v: any) => v ? dayjs.unix(v).format('YYYY-MM-DD') : '-',
    },
    {
      title: '项目数',
      dataIndex: 'items_count',
      key: 'items_count',
      render: (v: number) => v ?? '-',
    },
  ];

  // 活跃服务列
  const serviceColumns = [
    {
      title: 'IP 段',
      key: 'subnet',
      width: 180,
      render: (_: any, r: any) => {
        const bs = r.billing_service || {};
        if (!bs.address || bs.cidr == null) return '-';
        const subnet = `${bs.address}/${bs.cidr}`;
        return (
          <Tooltip title="点击复制">
            <span
              style={{ fontFamily: 'monospace', fontWeight: 500, whiteSpace: 'nowrap', cursor: 'pointer' }}
              onClick={() => {
                navigator.clipboard.writeText(subnet).then(
                  () => message.success('已复制'),
                  () => message.error('复制失败'),
                );
              }}
            >
              {subnet}
            </span>
          </Tooltip>
        );
      },
    },
    {
      title: '状态',
      key: 'status',
      width: 90,
      render: (_: any, r: any) => {
        const v = r.billing_service?.status;
        if (!v) return '-';
        return <Tag color={STATUS_COLORS[v.toLowerCase()] || 'default'}>{v}</Tag>;
      },
    },
    {
      title: 'RIR',
      key: 'registry',
      width: 90,
      filters: [
        { text: 'ARIN', value: 'arin' },
        { text: 'RIPE NCC', value: 'ripencc' },
        { text: 'APNIC', value: 'apnic' },
        { text: 'AFRINIC', value: 'afrinic' },
        { text: 'LACNIC', value: 'lacnic' },
      ],
      onFilter: (value: any, r: any) =>
        (r.market_service?.registry || '').toLowerCase() === String(value),
      render: (_: any, r: any) => {
        const reg = r.market_service?.registry;
        if (!reg) return '-';
        return <Tag color={REGISTRY_COLORS[reg.toLowerCase()] || 'default'}>{reg.toUpperCase()}</Tag>;
      },
    },
    {
      title: '购买时间',
      key: 'start_date',
      width: 110,
      render: (_: any, r: any) => {
        const ts = r.billing_service?.start_date;
        return ts ? dayjs.unix(ts).format('YYYY-MM-DD') : '-';
      },
      sorter: (a: any, b: any) =>
        (a.billing_service?.start_date ?? 0) - (b.billing_service?.start_date ?? 0),
    },
    {
      title: '月费 (USD)',
      key: 'price',
      align: 'right' as const,
      width: 110,
      render: (_: any, r: any) => {
        const amount = r.billing_service?.recurring_amount;
        return amount != null ? `$${Number(amount).toFixed(2)}` : '-';
      },
      sorter: (a: any, b: any) =>
        (a.billing_service?.recurring_amount ?? 0) - (b.billing_service?.recurring_amount ?? 0),
    },
    {
      title: '下次到期',
      key: 'next_due_date',
      width: 110,
      render: (_: any, r: any) => {
        const ts = r.billing_service?.next_due_date;
        return ts ? dayjs.unix(ts).format('YYYY-MM-DD') : '-';
      },
      sorter: (a: any, b: any) =>
        (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0),
    },
    {
      title: '续费状态',
      key: 'renewalStatus',
      width: 110,
      filters: [
        { text: '未取消', value: 'active' },
        { text: '到期取消', value: 'cancelled' },
      ],
      filterMultiple: false,
      onFilter: (value: any, r: any) => r._renewalStatus === String(value),
      render: (_: any, r: any) => {
        const v = r._renewalStatus;
        if (v === 'cancelled') return <Tag color="warning">到期取消</Tag>;
        return <Tag color="success">未取消</Tag>;
      },
    },
    {
      title: 'LOA',
      key: 'loa_count',
      width: 60,
      align: 'center' as const,
      render: (_: any, r: any) => {
        const loas = r.loa;
        return Array.isArray(loas) ? loas.length : '-';
      },
    },
    {
      title: 'ASN / LOA 状态',
      key: 'asn',
      render: (_: any, r: any) => {
        const loas: any[] = Array.isArray(r.loa) ? r.loa : [];
        if (loas.length === 0) return <span style={{ color: '#999' }}>—</span>;
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {loas.map((loa: any) => (
              <Space key={loa.uuid} size={4} wrap>
                <span style={{ fontFamily: 'monospace', fontSize: 12 }}>AS{loa.asn}</span>
                <span style={{ fontSize: 12, color: '#555' }}>— {loa.as_name}</span>
                <Tag color={LOA_STATUS_COLORS[loa.status?.toLowerCase()] || 'default'} style={{ fontSize: 11, padding: '0 4px' }}>
                  {loa.status}
                </Tag>
              </Space>
            ))}
          </div>
        );
      },
    },
    {
      title: 'Service UUID',
      key: 'service_uuid',
      width: 120,
      ellipsis: true,
      render: (_: any, r: any) => {
        const uuid = r.billing_service?.uuid || r.market_service?.uuid;
        return uuid ? <span style={{ fontFamily: 'monospace', fontSize: 11 }}>{uuid}</span> : '-';
      },
    },
    {
      title: '操作',
      key: 'action',
      width: 60,
      fixed: 'right' as const,
      render: (_: any, r: any) => {
        const uuid = r.billing_service?.uuid;
        if (!uuid) return null;
        return (
          <Button
            type="link"
            size="small"
            icon={<ReloadOutlined spin={refreshingUuids.has(uuid)} />}
            disabled={refreshingUuids.has(uuid)}
            onClick={() => refreshSelectedServices([uuid])}
            title="从 IPXO 刷新此 IP 段"
          />
        );
      },
    },
  ];

  return (
    <div>
      {/* 统计卡片 */}
      <Row gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <Col xs={12} flex={1}>
          <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
            <Statistic title="记录数" value={servicesMeta.total} valueStyle={{ fontSize: 22 }} />
          </Card>
        </Col>
        <Col xs={12} flex={1}>
          <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
            <Statistic
              title="LOA"
              value={services.reduce((acc, r) => acc + (Array.isArray(r.loa) ? r.loa.length : 0), 0)}
              suffix={`/ ${services.length} 条`}
              valueStyle={{ fontSize: 22 }}
            />
          </Card>
        </Col>
        <Col xs={12} flex={1}>
          <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
            <Statistic
              title="月费合计 (USD)"
              value={services.reduce((acc, r) => acc + (r.billing_service?.recurring_amount ?? 0), 0).toFixed(2)}
              prefix="$"
              valueStyle={{ fontSize: 22, color: '#1677ff' }}
            />
          </Card>
        </Col>
        <Col xs={12} flex={1}>
          <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
            <Statistic
              title="RIR 分布"
              formatter={() => {
                const counts: Record<string, number> = {};
                services.forEach(r => {
                  const reg = r.market_service?.registry?.toUpperCase();
                  if (reg) counts[reg] = (counts[reg] || 0) + 1;
                });
                return (
                  <Space wrap size={4}>
                    {Object.entries(counts).map(([k, v]) => (
                      <Tag key={k} color={REGISTRY_COLORS[k.toLowerCase()] || 'default'}>{k}: {v}</Tag>
                    ))}
                  </Space>
                );
              }}
              valueStyle={{ fontSize: 14 }}
            />
          </Card>
        </Col>
        <Col xs={12} flex={1}>
          <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
            <div style={{ fontSize: 12, color: 'rgba(0,0,0,0.45)', marginBottom: 6 }}>IPXO 缓存</div>
            {cacheStatus ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <Tag
                    color={cacheStatus.exists ? (cacheStatus.isExpired ? 'orange' : 'green') : 'red'}
                    style={{ margin: 0 }}
                  >
                    {cacheStatus.exists ? (cacheStatus.isExpired ? '已过期' : '缓存有效') : '尚无缓存'}
                  </Tag>
                  <Button
                    size="small"
                    type="text"
                    icon={<SyncOutlined spin={cacheRefreshing} />}
                    loading={cacheRefreshing}
                    onClick={handleCacheRefresh}
                    style={{ padding: '0 4px', height: 22, fontSize: 12 }}
                  >
                    {cacheStatus.exists ? '刷新' : '立即缓存'}
                  </Button>
                </div>
                {cacheStatus.exists && (
                  <div style={{ fontSize: 11, color: '#888', lineHeight: 1.6 }}>
                    <div>{cacheStatus.cachedAt ? new Date(cacheStatus.cachedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '-'}</div>
                    <div>服务 {cacheStatus.servicesCount} · 发票 {cacheStatus.invoicesCount}</div>
                  </div>
                )}
              </>
            ) : (
              <span style={{ fontSize: 12, color: '#bbb' }}>加载中…</span>
            )}
          </Card>
        </Col>
      </Row>

      <Card>
        <Tabs
          activeKey={forcedTab ?? activeTab}
          tabBarStyle={forcedTab ? { display: 'none' } : undefined}
          onChange={(key) => {
            setActiveTab(key as 'upcoming' | 'services' | 'invoices');
            if (key === 'upcoming') loadRenewed(renewedDays);
          }}
          items={([
            {
              key: 'upcoming',
              label: (
                <Space>
                  <Badge count={upcoming.filter(r => {
                    const due = r.billing_service?.next_due_date;
                    return due && due - Math.floor(Date.now() / 1000) <= 3 * 86400;
                  }).length} size="small" offset={[4, 0]}>
                    <Space><WarningOutlined />近期续费</Space>
                  </Badge>
                </Space>
              ),
              children: (
                <>
                  <Row gutter={16} style={{ marginBottom: 16 }} align="middle">
                    <Col flex="auto">
                      <Space>
                        <span>查看未来</span>
                        <Select
                          value={upcomingDays}
                          onChange={(val) => { setUpcomingDays(val); loadUpcoming(val); }}
                          style={{ width: 90 }}
                          options={[
                            { label: '5 天', value: 5 },
                            { label: '7 天', value: 7 },
                            { label: '14 天', value: 14 },
                            { label: '30 天', value: 30 },
                          ]}
                        />
                        <span>内到期的 IP 段</span>
                        <Button
                          size="small"
                          icon={<ReloadOutlined />}
                          loading={upcomingLoading}
                          onClick={() => { loadUpcoming(upcomingDays); loadRenewed(renewedDays); }}
                        >刷新</Button>
                      </Space>
                    </Col>
                    <Col>
                      <Space>
                        {upcomingSelectedKeys.length > 0 && (
                          <Space>
                            <span style={{ fontSize: 13, color: '#666' }}>已选 {upcomingSelectedKeys.length} 个</span>
                            <Select
                              placeholder="批量设置续费状态"
                              style={{ width: 140 }}
                              loading={batchStatusSetting}
                              options={[
                                { label: '✅ 已续费', value: 'renewed' },
                                { label: '❌ 取消续费', value: 'cancelled' },
                                { label: '🔄 恢复待续费', value: 'not_renewed' },
                                { label: '💰 已退款', value: 'refunded' },
                              ]}
                              onChange={(val) => handleBatchSetStatus(val)}
                            />
                          </Space>
                        )}
                        <Button
                          icon={<MailOutlined />}
                          type="primary"
                          loading={notifySending}
                          disabled={upcoming.length === 0}
                          onClick={handleSendNotify}
                        >
                          发送提醒
                        </Button>
                      </Space>
                    </Col>
                  </Row>

                  {(() => {
                    const urgent = upcoming.filter(r => {
                      const due = r.billing_service?.next_due_date;
                      return due && due - Math.floor(Date.now() / 1000) <= 3 * 86400;
                    });
                    if (urgent.length === 0) return null;
                    return (
                      <Alert
                        type="error"
                        showIcon
                        icon={<WarningOutlined />}
                        style={{ marginBottom: 12 }}
                        message={`⚠️ 紧急提醒：${urgent.length} 个 IP 段将在 3 天内到期续费`}
                        description={urgent.map(r => {
                          const bs = r.billing_service;
                          const daysLeft = Math.ceil((bs.next_due_date - Math.floor(Date.now() / 1000)) / 86400);
                          return `${bs.address}/${bs.cidr}（${daysLeft <= 0 ? '今日到期' : `还剩 ${daysLeft} 天`}，${fmtFee(bs.recurring_amount, r._localSupplier)}/月）`;
                        }).join('　|　')}
                      />
                    );
                  })()}

                  {/* 合计信息放在表格上方 */}
                  {upcoming.length > 0 && (() => {
                    const totalFee = upcoming.reduce((acc, r) => acc + calcFee(r.billing_service?.recurring_amount, r._localSupplier), 0);
                    return (
                      <div style={{ marginBottom: 12, padding: '8px 12px', background: '#f0f5ff', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 24 }}>
                        <span style={{ fontWeight: 600 }}>合计 {upcoming.length} 个 IP 段</span>
                        <span>月费合计：<strong style={{ color: '#1677ff' }}>${totalFee.toFixed(2)}</strong></span>
                      </div>
                    );
                  })()}

                  <Table
                    loading={upcomingLoading}
                    dataSource={upcoming}
                    rowKey={(r, i) => r.billing_service?.uuid || r.market_service?.uuid || `up-${i}`}
                    size="small"
                    scroll={{ x: 1100 }}
                    pagination={false}
                    rowSelection={{
                      selectedRowKeys: upcomingSelectedKeys,
                      onChange: (keys) => setUpcomingSelectedKeys(keys as string[]),
                    }}
                    rowClassName={(r) => {
                      const due = r.billing_service?.next_due_date;
                      const secsLeft = due ? due - Math.floor(Date.now() / 1000) : Infinity;
                      if (secsLeft <= 86400) return 'row-urgent-critical';
                      if (secsLeft <= 3 * 86400) return 'row-urgent-warning';
                      return '';
                    }}
                    columns={[
                      {
                        title: 'IP 段',
                        key: 'subnet',
                        width: 150,
                        render: (_: any, r: any) => {
                          const bs = r.billing_service || {};
                          return bs.address
                            ? <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{bs.address}/{bs.cidr}</span>
                            : '-';
                        },
                      },
                      {
                        title: '到期日',
                        key: 'next_due_date',
                        width: 120,
                        defaultSortOrder: 'ascend' as const,
                        sorter: (a: any, b: any) =>
                          (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0),
                        render: (_: any, r: any) => {
                          const ts = r.billing_service?.next_due_date;
                          if (!ts) return '-';
                          const secsLeft = ts - Math.floor(Date.now() / 1000);
                          const daysLeft = Math.ceil(secsLeft / 86400);
                          const dateStr = dayjs.unix(ts).format('YYYY-MM-DD');
                          let color = '#52c41a';
                          if (daysLeft <= 1) color = '#ff4d4f';
                          else if (daysLeft <= 3) color = '#fa8c16';
                          else if (daysLeft <= 5) color = '#fadb14';
                          return (
                            <Tooltip title={daysLeft <= 0 ? '今日到期！' : `还剩 ${daysLeft} 天`}>
                              <Space size={4}>
                                <ClockCircleOutlined style={{ color }} />
                                <span style={{ color, fontWeight: daysLeft <= 3 ? 700 : 400 }}>{dateStr}</span>
                                <Tag color={daysLeft <= 1 ? 'red' : daysLeft <= 3 ? 'orange' : daysLeft <= 5 ? 'gold' : 'green'} style={{ fontSize: 11 }}>
                                  {daysLeft <= 0 ? '今日到期' : `${daysLeft}天后`}
                                </Tag>
                              </Space>
                            </Tooltip>
                          );
                        },
                      },
                      {
                        title: '月费+手续费 (USD)',
                        key: 'price',
                        width: 130,
                        align: 'right' as const,
                        render: (_: any, r: any) => {
                          const amount = r.billing_service?.recurring_amount;
                          return amount != null
                            ? <span style={{ fontWeight: 600 }}>{fmtFee(amount, r._localSupplier)}</span>
                            : '-';
                        },
                        sorter: (a: any, b: any) =>
                          calcFee(a.billing_service?.recurring_amount, a._localSupplier) - calcFee(b.billing_service?.recurring_amount, b._localSupplier),
                      },
                      {
                        title: 'RIR',
                        key: 'registry',
                        width: 90,
                        render: (_: any, r: any) => {
                          const reg = r.market_service?.registry;
                          if (!reg) return '-';
                          return <Tag color={REGISTRY_COLORS[reg.toLowerCase()] || 'default'}>{reg.toUpperCase()}</Tag>;
                        },
                      },
                      {
                        title: 'LOA',
                        key: 'loa_count',
                        width: 60,
                        align: 'center' as const,
                        render: (_: any, r: any) => Array.isArray(r.loa) ? r.loa.length : '-',
                      },
                      {
                        title: 'ASN / LOA 状态',
                        key: 'asn',
                        width: 220,
                        render: (_: any, r: any) => {
                          const loas: any[] = Array.isArray(r.loa) ? r.loa : [];
                          if (loas.length === 0) return <span style={{ color: '#999' }}>—</span>;
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                              {loas.map((loa: any) => (
                                <Space key={loa.uuid} size={4} wrap>
                                  <span style={{ fontFamily: 'monospace', fontSize: 12 }}>AS{loa.asn}</span>
                                  <span style={{ fontSize: 12, color: '#555' }}>— {loa.as_name}</span>
                                  <Tag color={LOA_STATUS_COLORS[loa.status?.toLowerCase()] || 'default'} style={{ fontSize: 11, padding: '0 4px' }}>
                                    {loa.status}
                                  </Tag>
                                </Space>
                              ))}
                            </div>
                          );
                        },
                      },
                      {
                        title: '供应商',
                        key: 'supplier',
                        width: 90,
                        render: (_: any, r: any) => {
                          const s = r._localSupplier;
                          return s ? <Tag>{s}</Tag> : <span style={{ color: '#ccc' }}>-</span>;
                        },
                      },
                      {
                        title: '项目组',
                        key: 'projectGroups',
                        width: 160,
                        render: (_: any, r: any) => {
                          const groups: string[] = r._localProjectGroups || [];
                          if (groups.length === 0) return <span style={{ color: '#ccc' }}>-</span>;
                          return (
                            <Space size={2} wrap>
                              {groups.map((g: string) => <Tag key={g} style={{ fontSize: 11 }}>{g}</Tag>)}
                            </Space>
                          );
                        },
                      },
                      {
                        title: '是否续费',
                        key: 'renewalStatus',
                        width: 130,
                        render: (_: any, r: any) => {
                          const bs = r.billing_service || {};
                          const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
                          const status = r._localRenewalStatus || 'not_renewed';
                          const display = RENEWAL_STATUS_DISPLAY[status as keyof typeof RENEWAL_STATUS_DISPLAY];
                          const statusColor = status === 'cancelled' ? 'orange' : status === 'renewed' ? 'green' : status === 'refunded' ? 'blue' : 'default';

                          if (editingRenewalSegment === seg) {
                            return (
                              <Select
                                size="small"
                                autoFocus
                                defaultValue={status}
                                style={{ width: 110 }}
                                loading={inlineSaving}
                                onChange={(val) => handleInlineSetStatus(seg, val)}
                                onBlur={() => setEditingRenewalSegment(null)}
                                options={[
                                  { label: '待续费', value: 'not_renewed' },
                                  { label: '已续费', value: 'renewed' },
                                  { label: '取消续费', value: 'cancelled' },
                                  { label: '已退款', value: 'refunded' },
                                ]}
                              />
                            );
                          }
                          return (
                            <Space size={4}>
                              <Tag color={statusColor} style={{ cursor: 'pointer' }} onClick={() => setEditingRenewalSegment(seg)}>
                                {display?.text || status}
                              </Tag>
                              <EditOutlined style={{ fontSize: 11, color: '#999', cursor: 'pointer' }} onClick={() => setEditingRenewalSegment(seg)} />
                            </Space>
                          );
                        },
                      },
                      {
                        title: '备注',
                        key: 'remark',
                        render: (_: any, r: any) => {
                          const bs = r.billing_service || {};
                          const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
                          const remark = r._localRemark || '';

                          if (editingRemarkSegment === seg) {
                            return (
                              <Space size={4}>
                                <Input
                                  size="small"
                                  autoFocus
                                  defaultValue={remark}
                                  style={{ width: 160 }}
                                  onChange={(e) => setEditingRemarkValue(e.target.value)}
                                  onPressEnter={() => handleInlineSetRemark(seg, editingRemarkValue)}
                                />
                                <Button size="small" type="text" icon={<CheckOutlined style={{ color: '#52c41a' }} />} loading={inlineSaving} onClick={() => handleInlineSetRemark(seg, editingRemarkValue)} />
                                <Button size="small" type="text" icon={<CloseOutlined style={{ color: '#999' }} />} onClick={() => setEditingRemarkSegment(null)} />
                              </Space>
                            );
                          }
                          return (
                            <Space size={4}>
                              {remark ? (
                                <Tooltip title={remark}>
                                  <span style={{ color: '#666', fontSize: 13, maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' }}>{remark}</span>
                                </Tooltip>
                              ) : (
                                <span style={{ color: '#ccc', fontSize: 12 }}>-</span>
                              )}
                              <EditOutlined style={{ fontSize: 11, color: '#999', cursor: 'pointer' }} onClick={() => { setEditingRemarkSegment(seg); setEditingRemarkValue(remark); }} />
                            </Space>
                          );
                        },
                      },
                    ]}
                  />

                  {/* 已续费 IP 段分区 */}
                  <Divider orientation="left" style={{ marginTop: 24 }}>
                    <Space>
                      <CheckCircleOutlined style={{ color: '#52c41a' }} />
                      <span style={{ color: '#52c41a', fontWeight: 600 }}>近期已续费</span>
                      <Select
                        size="small"
                        value={renewedDays}
                        onChange={(val) => { setRenewedDays(val); loadRenewed(val); }}
                        style={{ width: 80 }}
                        options={[
                          { label: '近1天', value: 1 },
                          { label: '近3天', value: 3 },
                          { label: '近7天', value: 7 },
                          { label: '近14天', value: 14 },
                          { label: '近30天', value: 30 },
                        ]}
                      />
                      <Select
                        size="small"
                        value={renewedSupplierFilter}
                        onChange={(val) => setRenewedSupplierFilter(val)}
                        style={{ minWidth: 90 }}
                        allowClear
                        placeholder="全部供应商"
                        options={[
                          { label: '全部', value: '' },
                          ...Array.from(new Set(renewed.map(r => r._localSupplier).filter(Boolean)))
                            .sort()
                            .map(s => ({ label: s as string, value: s as string })),
                        ]}
                      />
                      <Button size="small" icon={<ReloadOutlined />} loading={renewedLoading} onClick={() => loadRenewed(renewedDays)}>刷新</Button>
                    </Space>
                  </Divider>

                  {(() => {
                    const filteredRenewed = renewedSupplierFilter
                      ? renewed.filter(r => r._localSupplier === renewedSupplierFilter)
                      : renewed;
                    return filteredRenewed.length === 0 && !renewedLoading ? (
                      <div style={{ color: '#999', textAlign: 'center', padding: '16px 0', fontSize: 13 }}>
                        近 {renewedDays} 天内暂无已续费的 IP 段{renewedSupplierFilter ? `（供应商：${renewedSupplierFilter}）` : ''}
                      </div>
                    ) : (
                      <Table
                        loading={renewedLoading}
                        dataSource={filteredRenewed}
                        rowKey={(r, i) => r.billing_service?.uuid || r.market_service?.uuid || `ren-${i}`}
                        size="small"
                        scroll={{ x: 900 }}
                        pagination={false}
                      columns={[
                        {
                          title: 'IP 段',
                          key: 'subnet',
                          width: 150,
                          render: (_: any, r: any) => {
                            const bs = r.billing_service || {};
                            return bs.address
                              ? <span style={{ fontFamily: 'monospace', fontWeight: 600, color: '#52c41a' }}>{bs.address}/{bs.cidr}</span>
                              : '-';
                          },
                        },
                        {
                          title: '续费日',
                          key: 'next_due_date',
                          width: 120,
                          sorter: (a: any, b: any) =>
                            (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0),
                          render: (_: any, r: any) => {
                            const ts = r.billing_service?.next_due_date;
                            return ts ? dayjs.unix(ts).format('YYYY-MM-DD') : '-';
                          },
                        },
                        {
                          title: '月费+手续费 (USD)',
                          key: 'price',
                          width: 130,
                          align: 'right' as const,
                          render: (_: any, r: any) => {
                            const amount = r.billing_service?.recurring_amount;
                            return amount != null ? <span style={{ fontWeight: 600 }}>{fmtFee(amount, r._localSupplier)}</span> : '-';
                          },
                        },
                        {
                          title: 'RIR',
                          key: 'registry',
                          width: 90,
                          render: (_: any, r: any) => {
                            const reg = r.market_service?.registry;
                            if (!reg) return '-';
                            return <Tag color={REGISTRY_COLORS[reg.toLowerCase()] || 'default'}>{reg.toUpperCase()}</Tag>;
                          },
                        },
                        {
                          title: '状态',
                          key: 'renewalStatus',
                          width: 100,
                          render: () => <Tag color="green"><CheckCircleOutlined /> 已续费</Tag>,
                        },
                        {
                          title: '供应商',
                          key: 'supplier',
                          width: 90,
                          render: (_: any, r: any) => {
                            const s = r._localSupplier;
                            return s ? <Tag>{s}</Tag> : <span style={{ color: '#ccc' }}>-</span>;
                          },
                        },
                        {
                          title: '项目组',
                          key: 'projectGroups',
                          width: 160,
                          render: (_: any, r: any) => {
                            const groups: string[] = r._localProjectGroups || [];
                            if (groups.length === 0) return <span style={{ color: '#ccc' }}>-</span>;
                            return (
                              <Space size={2} wrap>
                                {groups.map((g: string) => <Tag key={g} style={{ fontSize: 11 }}>{g}</Tag>)}
                              </Space>
                            );
                          },
                        },
                        {
                          title: '备注',
                          key: 'remark',
                          render: (_: any, r: any) => {
                            const bs = r.billing_service || {};
                            const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
                            const remark = r._localRemark || '';
                            if (editingRemarkSegment === seg) {
                              return (
                                <Space size={4}>
                                  <Input
                                    size="small"
                                    autoFocus
                                    defaultValue={remark}
                                    style={{ width: 160 }}
                                    onChange={(e) => setEditingRemarkValue(e.target.value)}
                                    onPressEnter={() => handleInlineSetRemark(seg, editingRemarkValue)}
                                  />
                                  <Button size="small" type="text" icon={<CheckOutlined style={{ color: '#52c41a' }} />} loading={inlineSaving} onClick={() => handleInlineSetRemark(seg, editingRemarkValue)} />
                                  <Button size="small" type="text" icon={<CloseOutlined style={{ color: '#999' }} />} onClick={() => setEditingRemarkSegment(null)} />
                                </Space>
                              );
                            }
                            return (
                              <Space size={4}>
                                {remark ? (
                                  <Tooltip title={remark}>
                                    <span style={{ color: '#666', fontSize: 13, maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-block' }}>{remark}</span>
                                  </Tooltip>
                                ) : (
                                  <span style={{ color: '#ccc', fontSize: 12 }}>-</span>
                                )}
                                <EditOutlined style={{ fontSize: 11, color: '#999', cursor: 'pointer' }} onClick={() => { setEditingRemarkSegment(seg); setEditingRemarkValue(remark); }} />
                              </Space>
                            );
                          },
                        },
                      ]}
                    />
                    );
                  })()}
                </>
              ),
            },
            {
              key: 'services',
              label: (
                <Space>
                  <CloudServerOutlined />
                  {`已租用IP段 (${servicesMeta.total})`}
                </Space>
              ),
              children: (
                <>
                  <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Space wrap style={{ flex: 1 }}>
                      <Input
                        placeholder="搜索IP段，多个用逗号/空格分隔"
                        value={servicesSearch}
                        onChange={e => setServicesSearch(e.target.value)}
                        onPressEnter={handleServicesSearch}
                        style={{ width: 260 }}
                        allowClear
                        suffix={<SearchOutlined style={{ cursor: 'pointer', color: '#999' }} onClick={handleServicesSearch} />}
                      />
                      <Select
                        value={servicesAsnFilter}
                        onChange={(v) => {
                          setServicesAsnFilter(v as 'all' | 'no_asn' | 'specific');
                          setServicesAsnValue('');
                        }}
                        style={{ width: 120 }}
                        options={[
                          { label: 'ASN: 全部', value: 'all' },
                          { label: '无 ASN', value: 'no_asn' },
                          { label: '指定 ASN', value: 'specific' },
                        ]}
                      />
                      {servicesAsnFilter === 'specific' && (
                        <Input
                          placeholder="输入ASN号"
                          value={servicesAsnValue}
                          onChange={e => setServicesAsnValue(e.target.value)}
                          style={{ width: 110 }}
                        />
                      )}
                    </Space>
                    <Space>
                      <Button
                        size="small"
                        onClick={() => {
                          setServicesSearch('');
                          setServicesAsnFilter('all');
                          setServicesAsnValue('');
                          setServicesTableFilters({});
                          setServicesTableKey(k => k + 1);
                        }}
                      >
                        清空筛选
                      </Button>
                      <Button
                        icon={<SyncOutlined />}
                        size="small"
                        onClick={handleLeasedSyncPreview}
                        loading={leasedSyncLoading}
                      >
                        同步到IP管理
                      </Button>
                      <Button
                        icon={<ReloadOutlined />}
                        size="small"
                        loading={servicesLoading}
                        onClick={() => {
                          setServicesSearch('');
                          setServicesAsnFilter('all');
                          setServicesAsnValue('');
                          setServicesTableFilters({});
                          setServicesTableKey(k => k + 1);
                          loadServices(true);
                        }}
                      >
                        刷新数据
                      </Button>
                    </Space>
                  </div>
                  <div style={{ marginBottom: 12 }}>
                    <Space>
                      <Button
                        type="primary"
                        disabled={servicesSelectedKeys.length === 0}
                        onClick={() => { setSetAsnNumber(null); setSetAsnCompany(''); setSetAsnVisible(true); }}
                      >
                        设置 ASN ({servicesSelectedKeys.length})
                      </Button>
                      <Button
                        disabled={servicesSelectedKeys.length === 0 || !services.some(r => servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid) && Array.isArray(r.loa) && r.loa.length > 0)}
                        onClick={() => {
                          const tasks = services
                            .filter(r => servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid) && Array.isArray(r.loa) && r.loa.length > 0)
                            .flatMap(r => (r.loa as any[]).map((loa: any) => ({
                              subnet: `${r.billing_service?.address}/${r.billing_service?.cidr}`,
                              asn: loa.asn,
                              status: 'pending' as const,
                            })));
                          setRemoveAsnResults(tasks);
                          setRemoveAsnVisible(true);
                        }}
                      >
                        取消 ASN ({servicesSelectedKeys.length})
                      </Button>
                      <Button
                        danger
                        disabled={servicesSelectedKeys.length === 0}
                        onClick={() => { setCancelType('end_of_period'); setCancelReason('End of project'); setCancelUseAgain(true); setCancelVisible(true); }}
                      >
                        取消续费 ({servicesSelectedKeys.length})
                      </Button>
                      <Button
                        icon={<CopyOutlined />}
                        disabled={servicesSelectedKeys.length === 0}
                        onClick={() => {
                          const subnets = services
                            .filter(r => servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid))
                            .map(r => `${r.billing_service?.address || ''}/${r.billing_service?.cidr ?? ''}`)
                            .filter(Boolean);
                          if (!subnets.length) { message.warning('无有效 IP 段'); return; }
                          navigator.clipboard.writeText(subnets.join('\n')).then(
                            () => message.success(`已复制 ${subnets.length} 个 IP 段`),
                            () => message.error('复制失败'),
                          );
                        }}
                      >
                        复制IP段 ({servicesSelectedKeys.length})
                      </Button>
                      <Button
                        icon={<ReloadOutlined />}
                        loading={refreshSelectedLoading}
                        disabled={servicesSelectedKeys.length === 0}
                        onClick={async () => {
                          const uuids = services
                            .filter(r => servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid))
                            .map(r => r.billing_service?.uuid)
                            .filter(Boolean);
                          if (!uuids.length) { message.warning('无有效服务'); return; }
                          setRefreshSelectedLoading(true);
                          await refreshSelectedServices(uuids);
                          setRefreshSelectedLoading(false);
                        }}
                      >
                        刷新选中 ({servicesSelectedKeys.length})
                      </Button>
                      <Button
                        disabled={servicesSelectedKeys.length === 0}
                        onClick={() => setServicesSelectedKeys([])}
                      >
                        取消选择
                      </Button>
                    </Space>
                  </div>

                  <Table
                    key={servicesTableKey}
                    loading={servicesLoading}
                    dataSource={filteredServices}
                    columns={serviceColumns}
                    rowKey={(r, i) => r.billing_service?.uuid || r.market_service?.uuid || `idx-${i}`}
                    rowSelection={{
                      selectedRowKeys: servicesSelectedKeys,
                      onChange: (keys) => setServicesSelectedKeys(keys as string[]),
                    }}
                    size="small"
                    scroll={{ x: 1100 }}
                    pagination={false}
                    onChange={() => {
                      setServicesSelectedKeys([]);
                    }}
                  />
                </>
              ),
            },
            {
              key: 'invoices',
              label: (
                <Space>
                  <DollarOutlined />
                  {`发票 (${invoicesMeta.total || invoices.length})`}
                </Space>
              ),
              children: (
                <>
                  <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
                    {invoicesCachedAt && (
                      <Typography.Text type="secondary" style={{ fontSize: 12, flex: 1 }}>
                        缓存于 {new Date(invoicesCachedAt).toLocaleString('zh-CN')}
                      </Typography.Text>
                    )}
                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                    <Button
                      icon={<ReloadOutlined />}
                      loading={invoicesLoading}
                      onClick={() => loadInvoices(true)}
                    >
                      刷新
                    </Button>
                    <Button
                      type="primary"
                      icon={<SyncOutlined />}
                      loading={invoiceSyncing}
                      onClick={handleInvoiceSync}
                    >
                      同步发票
                    </Button>
                    </div>
                  </div>
                  <Table
                    loading={invoicesLoading}
                    dataSource={invoices}
                    columns={invoiceColumns}
                    rowKey={(r, i) => r.uuid || r.id || r.invoice_number || `inv-${i}`}
                    size="small"
                    pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条` }}
                  />
                </>
              ),
            },
          ] as any[]).filter(t => forcedTab ? t.key === forcedTab : t.key === 'upcoming')}
        />
      </Card>

      {/* 同步预览弹窗 */}
      <Modal
        title={
          <Space>
            <SyncOutlined />
            同步 IPXO 数据到 IP 管理
            <Tag color="blue">
              {syncMode === 'all' ? '全部' : syncMode === 'add_only' ? '仅新增' : '仅同步状态'}
            </Tag>
          </Space>
        }
        open={syncPreviewVisible}
        onCancel={() => { setSyncPreviewVisible(false); setSyncPreview(null); }}
        width={780}
        footer={[
          <Button key="cancel" onClick={() => { setSyncPreviewVisible(false); setSyncPreview(null); }}>取消</Button>,
          <Button
            key="execute"
            type="primary"
            icon={<SyncOutlined />}
            loading={syncExecuting}
            disabled={!syncPreview || (syncPreview.toAdd === 0 && syncPreview.toUpdate === 0 && (syncPreview.toReactivate || 0) === 0)}
            onClick={handleSyncExecute}
          >
            确认同步
          </Button>,
        ]}
      >
        {syncPreviewLoading ? (
          <div style={{ textAlign: 'center', padding: 40 }}>
            <Spin tip="正在从 IPXO 拉取全量数据并比对，请稍候..." />
            <div style={{ marginTop: 12, color: '#999', fontSize: 12 }}>数据量较大，可能需要 30~60 秒</div>
          </div>
        ) : syncPreview ? (
          <div>
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}><Statistic title="IPXO 总服务数" value={syncPreview.ipxoTotal} /></Col>
              <Col span={6}><Statistic title="本地 IP 段数" value={syncPreview.localTotal} /></Col>
              <Col span={6}><Statistic title="待新增" value={syncPreview.toAdd} valueStyle={{ color: '#52c41a' }} /></Col>
              <Col span={6}><Statistic title="待更新状态" value={syncPreview.toUpdate} valueStyle={{ color: '#fa8c16' }} /></Col>
            </Row>
            {(syncPreview.toReactivate || 0) > 0 && (
              <Row gutter={16} style={{ marginBottom: 16 }}>
                <Col span={6}><Statistic title="待重新激活" value={syncPreview.toReactivate} valueStyle={{ color: '#1677ff' }} /></Col>
                <Col span={18}><div style={{ color: '#999', fontSize: 12, paddingTop: 24 }}>IPXO 仍为 Active，但本地已标记为取消/退款的 IP 段（退租后重新租用）</div></Col>
              </Row>
            )}

            {syncPreview.toAdd === 0 && syncPreview.toUpdate === 0 && (syncPreview.toReactivate || 0) === 0 && (
              <Alert type="success" showIcon message="本地数据与 IPXO 已完全同步，无需操作" />
            )}

            {syncPreview.toAddItems?.length > 0 && (
              <>
                <Divider orientation="left"><Tag color="green">新增 {syncPreview.toAdd} 条</Tag>IPXO 有但本地未录入的 IP 段</Divider>
                <Table
                  size="small"
                  dataSource={syncPreview.toAddItems}
                  rowKey={(r: any, i: any) => r.marketUuid || `add-${i}`}
                  pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
                  columns={[
                    { title: 'IP 段', key: 'seg', render: (_: any, r: any) => <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{r.segment}</span> },
                    { title: 'RIR', dataIndex: 'registry', key: 'registry', render: (v: string) => v ? <Tag color={REGISTRY_COLORS[v.toLowerCase()] || 'default'}>{v.toUpperCase()}</Tag> : '-' },
                    { title: '月费', dataIndex: 'monthlyPrice', key: 'price', align: 'right' as const, render: (v: number) => `$${Number(v).toFixed(2)}` },
                    { title: '续费日', dataIndex: 'nextDueDate', key: 'due' },
                    { title: 'LOA 数', key: 'loa', render: (_: any, r: any) => Array.isArray(r.loa) ? r.loa.length : '-' },
                  ]}
                />
              </>
            )}

            {syncPreview.toUpdateItems?.filter((i: any) => i._action === 'update_status').length > 0 && (
              <>
                <Divider orientation="left"><Tag color="orange">更新状态 {syncPreview.toUpdate} 条</Tag>IPXO 已终止、本地仍为 renewed/not_renewed</Divider>
                <Table
                  size="small"
                  dataSource={syncPreview.toUpdateItems.filter((i: any) => i._action === 'update_status')}
                  rowKey={(r: any, i: any) => r.localId || `upd-${i}`}
                  pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
                  columns={[
                    { title: 'IP 段', key: 'seg', render: (_: any, r: any) => <span style={{ fontFamily: 'monospace' }}>{r.segment}</span> },
                    { title: '原状态', dataIndex: 'oldRenewalStatus', key: 'old', render: (v: string) => v ? <Tag>{v}</Tag> : '-' },
                    { title: '→ 新状态', dataIndex: 'newRenewalStatus', key: 'new', render: (v: string) => v ? <Tag color="orange">{v}</Tag> : '-' },
                    { title: 'IPXO 状态', dataIndex: 'ipxoStatus', key: 'ipxo', render: (v: string) => <Tag color="red">{v}</Tag> },
                    { title: '月费', dataIndex: 'monthlyPrice', key: 'price', align: 'right' as const, render: (v: number) => `$${Number(v).toFixed(2)}` },
                  ]}
                />
              </>
            )}

            {syncPreview.toReactivateItems?.length > 0 && (
              <>
                <Divider orientation="left"><Tag color="blue">重新激活 {syncPreview.toReactivate} 条</Tag>IPXO 仍为 Active，本地已取消/退款（退租后重新租用）</Divider>
                <Table
                  size="small"
                  dataSource={syncPreview.toReactivateItems}
                  rowKey={(r: any, i: any) => r.localId || `react-${i}`}
                  pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
                  columns={[
                    { title: 'IP 段', key: 'seg', render: (_: any, r: any) => <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{r.segment}</span> },
                    { title: '本地状态', dataIndex: 'oldRenewalStatus', key: 'old', render: (v: string) => <Tag color="red">{v}</Tag> },
                    { title: '取消日期', dataIndex: 'oldCancellationDate', key: 'cancel' },
                    { title: '月费', dataIndex: 'monthlyPrice', key: 'price', align: 'right' as const, render: (v: number) => `$${Number(v).toFixed(2)}` },
                  ]}
                />
              </>
            )}

            <Alert
              type="info"
              showIcon
              style={{ marginTop: 12 }}
              message="同步说明"
              description="新增的 IP 段将标记为 IPXO API 来源，宣告地区、项目组等信息需同步后在 IP 管理中手动补充。同步操作不可撤销，建议确认后再执行。"
            />
          </div>
        ) : null}
      </Modal>

      {/* 已租用IP同步预览弹窗 */}
      <Modal
        title="同步到 IP 管理 — 预览"
        open={leasedSyncVisible}
        onCancel={() => { setLeasedSyncVisible(false); setLeasedSyncPreview(null); }}
        width={700}
        footer={[
          <Button key="cancel" onClick={() => { setLeasedSyncVisible(false); setLeasedSyncPreview(null); }}>取消</Button>,
          <Button
            key="exec"
            type="primary"
            loading={leasedSyncExecuting}
            disabled={!leasedSyncPreview || (leasedSyncPreview.toAdd === 0 && leasedSyncPreview.toCancel === 0 && (leasedSyncPreview.toReactivate || 0) === 0)}
            onClick={handleLeasedSyncExecute}
          >
            确认执行
          </Button>,
        ]}
      >
        {leasedSyncLoading ? (
          <div style={{ textAlign: 'center', padding: 32 }}><Spin tip="正在计算差异..." /></div>
        ) : leasedSyncPreview ? (
          <>
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}><Card size="small"><Statistic title="IPXO缓存总数" value={leasedSyncPreview.cacheTotal} /></Card></Col>
              <Col span={6}><Card size="small"><Statistic title="本地总数" value={leasedSyncPreview.localTotal} /></Card></Col>
              <Col span={6}><Card size="small"><Statistic title="待新增" value={leasedSyncPreview.toAdd} valueStyle={{ color: '#52c41a' }} /></Card></Col>
              <Col span={6}><Card size="small"><Statistic title="待取消" value={leasedSyncPreview.toCancel} valueStyle={{ color: '#fa8c16' }} /></Card></Col>
            </Row>
            {(leasedSyncPreview.toReactivate || 0) > 0 && (
              <Row gutter={16} style={{ marginBottom: 16 }}>
                <Col span={6}><Card size="small"><Statistic title="待重新激活" value={leasedSyncPreview.toReactivate} valueStyle={{ color: '#1677ff' }} /></Card></Col>
                <Col span={18}><div style={{ color: '#999', fontSize: 12, paddingTop: 24 }}>退租后重新租用的 IP 段，将恢复为正常状态</div></Col>
              </Row>
            )}
            {leasedSyncPreview.toAdd === 0 && leasedSyncPreview.toCancel === 0 && (leasedSyncPreview.toReactivate || 0) === 0 && (
              <Alert type="success" showIcon message="数据已是最新，无需同步" />
            )}

            {leasedSyncPreview.toAddItems?.length > 0 && (
              <>
                <Divider orientation="left" plain><span style={{ color: '#52c41a' }}>待新增 {leasedSyncPreview.toAdd} 条</span></Divider>
                <Table
                  size="small"
                  dataSource={leasedSyncPreview.toAddItems}
                  rowKey="segment"
                  pagination={{ pageSize: 5, simple: true }}
                  columns={[
                    { title: 'IP 段', dataIndex: 'segment', key: 'seg', render: (v: string) => <span style={{ fontFamily: 'monospace' }}>{v}</span> },
                    { title: '月费', dataIndex: 'monthlyPrice', key: 'price', align: 'right' as const, render: (v: number) => `$${Number(v).toFixed(2)}` },
                    { title: '续费日', dataIndex: 'nextDueDate', key: 'due' },
                    { title: 'RIR', dataIndex: 'registry', key: 'rir', render: (v: string) => v ? <Tag>{v.toUpperCase()}</Tag> : '-' },
                  ]}
                />
              </>
            )}

            {leasedSyncPreview.toCancelItems?.length > 0 && (
              <>
                <Divider orientation="left" plain><span style={{ color: '#fa8c16' }}>待取消 {leasedSyncPreview.toCancel} 条（本地有，IPXO缓存已无）</span></Divider>
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginBottom: 8 }}
                  message="以下 IP 段在本地标记为 IPXO 来源，但 IPXO 缓存中已无 active 记录，将设为「取消续费」，取消日期为续费日前一天"
                />
                <Table
                  size="small"
                  dataSource={leasedSyncPreview.toCancelItems}
                  rowKey="segment"
                  pagination={{ pageSize: 5, simple: true }}
                  columns={[
                    { title: 'IP 段', dataIndex: 'segment', key: 'seg', render: (v: string) => <span style={{ fontFamily: 'monospace' }}>{v}</span> },
                    { title: '本地状态', dataIndex: 'oldRenewalStatus', key: 'status', render: (v: string) => <Tag>{v}</Tag> },
                    { title: '续费日', dataIndex: 'renewalDate', key: 'renewal' },
                    { title: '取消日（执行后）', dataIndex: 'cancellationDate', key: 'cancel', render: (v: string) => v ? <Tag color="orange">{v}</Tag> : '-' },
                  ]}
                />
              </>
            )}

            {leasedSyncPreview.toReactivateItems?.length > 0 && (
              <>
                <Divider orientation="left" plain><span style={{ color: '#1677ff' }}>待重新激活 {leasedSyncPreview.toReactivate} 条（退租后重新租用）</span></Divider>
                <Table
                  size="small"
                  dataSource={leasedSyncPreview.toReactivateItems}
                  rowKey="segment"
                  pagination={{ pageSize: 5, simple: true }}
                  columns={[
                    { title: 'IP 段', dataIndex: 'segment', key: 'seg', render: (v: string) => <span style={{ fontFamily: 'monospace', fontWeight: 600 }}>{v}</span> },
                    { title: '本地状态', dataIndex: 'oldRenewalStatus', key: 'status', render: (v: string) => <Tag color="red">{v}</Tag> },
                    { title: '取消日期', dataIndex: 'oldCancellationDate', key: 'cancel' },
                    { title: '月费', dataIndex: 'monthlyPrice', key: 'price', align: 'right' as const, render: (v: number) => `$${Number(v).toFixed(2)}` },
                  ]}
                />
              </>
            )}

          </>
        ) : null}
      </Modal>

      {/* 设置 ASN 弹窗 */}
      <Modal
        title="设置 ASN"
        open={setAsnVisible}
        onCancel={() => setSetAsnVisible(false)}
        onOk={handleSetAsnSubmit}
        confirmLoading={setAsnLoading}
        okText="加入购物车"
      >
        <Alert
          type="info"
          showIcon
          message="ASN 设置后需在 IPXO 平台手动完成支付"
          style={{ marginBottom: 16 }}
        />
        <div style={{ marginBottom: 12 }}>
          <span style={{ display: 'block', marginBottom: 4, fontWeight: 500 }}>已选 IP 段（{servicesSelectedKeys.length} 个）</span>
          <div style={{ maxHeight: 120, overflow: 'auto', background: '#f5f5f5', padding: 8, borderRadius: 4, fontFamily: 'monospace', fontSize: 12 }}>
            {services
              .filter(r => servicesSelectedKeys.includes(r.billing_service?.uuid || r.market_service?.uuid))
              .map(r => `${r.billing_service?.address || ''}/${r.billing_service?.cidr ?? ''}`)
              .join('\n')}
          </div>
        </div>
        <div style={{ marginBottom: 12 }}>
          <span style={{ display: 'block', marginBottom: 4 }}>ASN 号码 *</span>
          <InputNumber
            style={{ width: '100%' }}
            placeholder="例如 13335"
            value={setAsnNumber}
            onChange={v => setSetAsnNumber(v)}
            min={1}
          />
        </div>
        <div>
          <span style={{ display: 'block', marginBottom: 4 }}>公司名称（可选）</span>
          <Input
            placeholder="用于 LOA 文件上的公司名"
            value={setAsnCompany}
            onChange={e => setSetAsnCompany(e.target.value)}
          />
        </div>
      </Modal>

      {/* 取消 ASN 弹窗 */}
      <Modal
        title="取消 ASN 授权"
        open={removeAsnVisible}
        onCancel={() => { if (!removeAsnLoading) { setRemoveAsnVisible(false); setRemoveAsnResults([]); } }}
        onOk={handleRemoveAsnSubmit}
        confirmLoading={removeAsnLoading}
        okText="确认移除"
        okButtonProps={{ danger: true }}
      >
        {removeAsnResults.some(r => r.status !== 'pending') ? (
          <div>
            {removeAsnResults.map((r, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 13 }}>
                {r.status === 'ok' && <Tag color="success" style={{ margin: 0 }}>成功</Tag>}
                {r.status === 'err' && <Tag color="error" style={{ margin: 0 }}>失败</Tag>}
                {r.status === 'pending' && <Tag color="default" style={{ margin: 0 }}>等待</Tag>}
                <span style={{ fontFamily: 'monospace' }}>{r.subnet}</span>
                <span style={{ color: '#666' }}>AS{r.asn}</span>
                {r.status === 'err' && <span style={{ color: '#cf1322', fontSize: 12 }}>{r.msg}</span>}
              </div>
            ))}
          </div>
        ) : (
          <div>
            <Alert type="warning" showIcon message="以下 LOA 授权将被移除，操作不可撤销" style={{ marginBottom: 12 }} />
            <div style={{ maxHeight: 240, overflow: 'auto' }}>
              {removeAsnResults.map((r, i) => (
                <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 4, fontSize: 13 }}>
                  <span style={{ fontFamily: 'monospace', minWidth: 160 }}>{r.subnet}</span>
                  <span style={{ color: '#1677ff' }}>AS{r.asn}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>

      {/* 取消续费弹窗 */}
      <Modal
        title="取消续费"
        open={cancelVisible}
        onCancel={() => setCancelVisible(false)}
        onOk={handleCancelSubmit}
        confirmLoading={cancelLoading}
        okText="确认取消"
        okButtonProps={{ danger: true }}
      >
        <Alert
          type="warning"
          showIcon
          message={`即将取消 ${servicesSelectedKeys.length} 个 IP 段的续费`}
          style={{ marginBottom: 16 }}
        />
        <div style={{ marginBottom: 16 }}>
          <span style={{ display: 'block', marginBottom: 4, fontWeight: 500 }}>取消时机</span>
          <Select
            value={cancelType}
            onChange={v => setCancelType(v)}
            style={{ width: '100%' }}
            options={[
              { label: 'End of the billing cycle（当前计费周期结束后取消）', value: 'end_of_period' },
              { label: 'Immediate（立即取消，不可撤销）', value: 'immediate' },
            ]}
          />
        </div>
        <div style={{ marginBottom: 16 }}>
          <span style={{ display: 'block', marginBottom: 4, fontWeight: 500 }}>取消原因</span>
          <Select
            value={cancelReason}
            onChange={v => setCancelReason(v)}
            style={{ width: '100%' }}
            options={[
              { label: 'End of project', value: 'End of project' },
              { label: 'Pricing', value: 'Pricing' },
              { label: 'Other', value: 'Other' },
            ]}
          />
        </div>
        <div>
          <span style={{ display: 'block', marginBottom: 4, fontWeight: 500 }}>是否还会使用 IPXO 服务</span>
          <Select
            value={cancelUseAgain}
            onChange={v => setCancelUseAgain(v)}
            style={{ width: '100%' }}
            options={[
              { label: 'Yes', value: true },
              { label: 'No', value: false },
            ]}
          />
        </div>
      </Modal>
    </div>
  );
};

export default IPXOBilling;
