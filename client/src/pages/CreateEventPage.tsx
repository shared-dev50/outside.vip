import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { resolveOrganizerEventUiPermissions } from '../lib/eventPermissions';
import { useOptionalAuth } from '../context/AuthContext';
import { EmailVerificationGate } from '../components/auth/EmailVerificationGate';
import { AuthFormCard } from '../components/auth/AuthFormCard';
import { PasswordInput } from '../components/common/PasswordInput';
import { EventCoverImage } from '../components/events/EventCoverImage';
import { OpenTicketSalesModal, OpenTicketSalesModalEvent } from '../components/organizer/OpenTicketSalesModal';
import {
  EventCategory,
  RecurrenceFrequency,
  EventFeatureType,
  EventGalleryImage,
  EventFeature,
  User,
  StripeConnectedAccountStatus,
  StripeConnectCountry,
} from '../types';
import {
  ArrowLeft,
  Save,
  Globe,
  Calendar,
  Ticket,
  Eye,
  Plus,
  Trash2,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  Upload,
  RefreshCw,
  X,
  Lock,
  Repeat,
  ChevronRight,
  ChevronLeft,
  Check,
  Ban,
  Clock,
  Layers,
  Image as ImageIcon,
  Video,
  Users,
  Shield,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import {
  calculateCombinedEarnings,
  calculateDisplayPriceFromGross,
  calculateGrossPriceFromDisplay,
  MIN_PAID_DISPLAY_PRICE_CENTS,
  formatCents,
} from '../lib/fees';
import { extractYouTubeVideoId, getYouTubeEmbedUrl } from '../lib/youtube';
import { ImageCropModal } from '../components/events/ImageCropModal';
import { UploadProgressCard, UploadProgressInfo } from '../components/events/UploadProgressCard';
import { LocationAutocompleteInput } from '../components/events/LocationAutocompleteInput';
import { TicketTierEditorSection } from '../components/events/TicketTierEditorSection';
import { StripeOnboardingGateModal } from '../components/events/StripeOnboardingGateModal';
import {
  isStripeReadyForPaidPublishing,
  hasVisiblePaidTicketTier,
  isStripeOnboardingIncompleteError,
  buildEventEditStripeUrls,
} from '../lib/stripeOnboardingGate';
import {
  TIMEZONE_GROUPS,
  formatTimezoneDisplay,
  DEFAULT_US_TIMEZONE,
  toIsoValueInTimezone,
  toInputValueInTimezone,
} from '../lib/timezone';
import { validateImageFile } from '../lib/imageCrop';
import { NumericInput } from '../components/common/NumericInput';
import {
  FormTicketTier,
  TicketTierFieldErrors,
  createEmptyTicketTier,
  mapExistingTicketTierToForm,
  validateTicketTiers,
  buildTicketTierPayload,
  computeVisibleMinDisplayPrice,
} from '../lib/ticketCreation';

export type WizardStep = 1 | 2 | 3 | 4;

export const PRESET_COVERS = [
  {
    name: 'Open Air Stage',
    url: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=1200&h=1500&q=85',
  },
  {
    name: 'Industrial Rave',
    url: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=1200&h=1500&q=85',
  },
  {
    name: 'Midnight Crowd',
    url: 'https://images.unsplash.com/photo-1516450360452-9312f5e86fc7?auto=format&fit=crop&w=1200&h=1500&q=85',
  },
  {
    name: 'Live Spotlight',
    url: 'https://images.unsplash.com/photo-1501281668745-f7f57925c3b4?auto=format&fit=crop&w=1200&h=1500&q=85',
  },
];

const WEEKDAY_NAMES = [
  { label: 'Sun', value: 0 },
  { label: 'Mon', value: 1 },
  { label: 'Tue', value: 2 },
  { label: 'Wed', value: 3 },
  { label: 'Thu', value: 4 },
  { label: 'Fri', value: 5 },
  { label: 'Sat', value: 6 },
];

const toInputValue = (dateString?: string | null) => {
  if (!dateString) return '';
  const d = new Date(dateString);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => n.toString().padStart(2, '0');
  const YYYY = d.getFullYear();
  const MM = pad(d.getMonth() + 1);
  const DD = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  return `${YYYY}-${MM}-${DD}T${hh}:${mm}`;
};

const toIsoValue = (localString?: string | null) => {
  if (!localString) return null;
  const d = new Date(localString);
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
};

interface CreateEventPageProps {
  initialUser?: User | null;
  initialIsLoading?: boolean;
}

export const CreateEventPage: React.FC<CreateEventPageProps> = ({
  initialUser,
  initialIsLoading,
}) => {
  const { id } = useParams<{ id: string }>();
  const isEditing = Boolean(id);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const auth = useOptionalAuth();
  const user = initialUser !== undefined ? initialUser : auth?.user;
  const isLoading = initialIsLoading !== undefined ? initialIsLoading : (auth?.isLoading ?? false);

  const [currentStep, setCurrentStep] = useState<WizardStep>(
    searchParams.get('step') === 'tickets' ? 3 : 1
  );

  const [title, setTitle] = useState('');
  const [titleValidationError, setTitleValidationError] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<EventCategory>('MUSIC');
  const [coverImageUrl, setCoverImageUrl] = useState(PRESET_COVERS[0].url);
  const [coverImagePublicId, setCoverImagePublicId] = useState<string | null>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const [imageUploadError, setImageUploadError] = useState<string | null>(null);

  const [galleryImages, setGalleryImages] = useState<EventGalleryImage[]>([]);
  const [isUploadingGallery, setIsUploadingGallery] = useState(false);
  const [galleryUploadError, setGalleryUploadError] = useState<string | null>(null);
  const [galleryUrlInput, setGalleryUrlInput] = useState('');

  const [coverCropModalOpen, setCoverCropModalOpen] = useState(false);
  const [selectedCoverRawFile, setSelectedCoverRawFile] = useState<File | null>(null);
  const [coverCroppedFile, setCoverCroppedFile] = useState<File | null>(null);
  const [coverUploadProgress, setCoverUploadProgress] = useState<UploadProgressInfo>({
    state: 'idle',
    filename: '',
    loadedBytes: 0,
    totalBytes: 0,
    percent: 0,
  });
  const coverAbortControllerRef = useRef<AbortController | null>(null);

  const [galleryCropModalOpen, setGalleryCropModalOpen] = useState(false);
  const [selectedGalleryRawFile, setSelectedGalleryRawFile] = useState<File | null>(null);
  const [galleryCroppedFile, setGalleryCroppedFile] = useState<File | null>(null);
  const [galleryUploadProgress, setGalleryUploadProgress] = useState<UploadProgressInfo>({
    state: 'idle',
    filename: '',
    loadedBytes: 0,
    totalBytes: 0,
    percent: 0,
  });
  const galleryAbortControllerRef = useRef<AbortController | null>(null);
  const isSubmittingRef = useRef<boolean>(false);
  const createdDraftIdRef = useRef<string | null>(null);
  const hydratedEventKeyRef = useRef<string | null>(null);
  const hydratedEventIdRef = useRef<string | null>(null);
  const handledStripeReturnRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [isCheckingStripeReadiness, setIsCheckingStripeReadiness] = useState(false);
  const [isPreparingOpenSales, setIsPreparingOpenSales] = useState(false);
  const [openSalesModalEvent, setOpenSalesModalEvent] =
    useState<OpenTicketSalesModalEvent | null>(null);
  const [showStripeGateModal, setShowStripeGateModal] = useState(false);
  const [stripeAccountStatus, setStripeAccountStatus] =
    useState<StripeConnectedAccountStatus | null>(null);
  const [stripeSupportedCountries, setStripeSupportedCountries] = useState<
    StripeConnectCountry[]
  >([]);
  const [stripeSelectedCountry, setStripeSelectedCountry] = useState<string>('US');
  const [isStartingStripeSetup, setIsStartingStripeSetup] = useState(false);
  const [stripeGateError, setStripeGateError] = useState<string | null>(null);
  const [stripeGateNotice, setStripeGateNotice] = useState<string | null>(null);

  const isAnyImageUploading = isUploadingImage || isUploadingGallery;

  const [youtubeVideoUrl, setYoutubeVideoUrl] = useState('');
  // New events default Discover visibility to true for announcing/publishing;
  // saving an ordinary DRAFT still forces showOnExplore=false until announced or published.
  const [showOnExplore, setShowOnExplore] = useState(true);
  const [hideGuestCount, setHideGuestCount] = useState(false);
  const [isPasswordProtected, setIsPasswordProtected] = useState(false);
  const [password, setPassword] = useState('');

  const [features, setFeatures] = useState<EventFeature[]>([]);
  const [isAddingFeature, setIsAddingFeature] = useState(false);
  const [newFeatureName, setNewFeatureName] = useState('');
  const [newFeatureType, setNewFeatureType] = useState<EventFeatureType>('PERFORMER');
  const [newFeatureImage, setNewFeatureImage] = useState('');
  const [newFeatureDesc, setNewFeatureDesc] = useState('');
  const [isUploadingFeatureImage, setIsUploadingFeatureImage] = useState(false);
  const [featureUploadError, setFeatureUploadError] = useState<string | null>(null);


  const [startAt, setStartAt] = useState('2026-11-20T20:00');
  const [endAt, setEndAt] = useState('2026-11-21T04:00');
  const [timezone, setTimezone] = useState(DEFAULT_US_TIMEZONE);
  const [isTimezoneManuallySelected, setIsTimezoneManuallySelected] = useState(false);

  const [isRecurring, setIsRecurring] = useState(false);
  const [recurrenceFrequency, setRecurrenceFrequency] = useState<RecurrenceFrequency>('WEEKLY');
  const [recurrenceInterval, setRecurrenceInterval] = useState<number | ''>(1);
  const [recurrenceWeekdays, setRecurrenceWeekdays] = useState<number[]>([5]); // Default Friday (5)
  const [recurrenceEndType, setRecurrenceEndType] = useState<'count' | 'until'>('count');
  const [recurrenceCount, setRecurrenceCount] = useState<number | ''>(4);
  const [recurrenceEndDate, setRecurrenceEndDate] = useState('2026-12-31T23:59');
  const [applyToFuture, setApplyToFuture] = useState(false);

  const [venueName, setVenueName] = useState('');
  const [venueAddress, setVenueAddress] = useState('');
  const [city, setCity] = useState('');
  const [country, setCountry] = useState('United States');
  const [latitude, setLatitude] = useState<number | null>(null);
  const [longitude, setLongitude] = useState<number | null>(null);
  const [placeId, setPlaceId] = useState<string | null>(null);

  const [ageRestriction, setAgeRestriction] = useState('18+');
  const [dressCode, setDressCode] = useState('');
  const [doorPolicy, setDoorPolicy] = useState('');

  const [currentStatus, setCurrentStatus] = useState<'DRAFT' | 'PRE_LAUNCH' | 'PUBLISHED' | 'CANCELLED'>('DRAFT');
  const [copiedPreLaunchLink, setCopiedPreLaunchLink] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelSeriesMode, setCancelSeriesMode] = useState(false);

  const [ticketTiers, setTicketTiers] = useState<FormTicketTier[]>([]);
  const [tierValidationErrors, setTierValidationErrors] = useState<
    Record<string, TicketTierFieldErrors>
  >({});

  const [notification, setNotification] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const showNotification = (type: 'success' | 'error', message: string) => {
    setNotification({ type, message });
    setTimeout(() => setNotification(null), 6000);
  };

  const { data: existingData, isLoading: isLoadingExisting } = useQuery({
    queryKey: ['organizer-event', id],
    queryFn: () => api.organizer.getEvent(id!),
    enabled: isEditing,
  });

  const existingEvent = existingData?.event;
  const uiPerms = resolveOrganizerEventUiPermissions(
    isEditing ? existingEvent : undefined,
    user
  );
  const canEditDetails = !isEditing || uiPerms.canEditDetails;
  const canManageTickets = !isEditing || uiPerms.canManageTickets;
  const canPublishOrUnpublish = !isEditing || uiPerms.canPublishOrUnpublish;
  const canCancelOccurrence = isEditing && uiPerms.canCancelOccurrence;
  const canCancelSeries = isEditing && uiPerms.canCancelSeries;
  const canAccessFinance = !isEditing || uiPerms.canAccessFinance;
  const isTicketsOnlyMode = isEditing && canManageTickets && !canEditDetails;
  const isDetailsOnlyMode = isEditing && canEditDetails && !canManageTickets;
  const isReadOnlyEditor = isEditing && !canEditDetails && !canManageTickets;
  const canSaveChanges = !isEditing || canEditDetails || canManageTickets;
  const activeStep: WizardStep = isTicketsOnlyMode ? 3 : currentStep;

  useEffect(() => {
    if (isTicketsOnlyMode) {
      setCurrentStep(3);
    }
  }, [isTicketsOnlyMode]);

  useEffect(() => {
    if (existingData?.event) {
      const evt = existingData.event;
      const syncKey = `${evt.id}:${evt.updatedAt || ''}:${evt.coverImageUrl || ''}:${evt.status || ''}`;
      if (hydratedEventKeyRef.current === syncKey) {
        return;
      }
      if (hasUnsavedChanges && hydratedEventKeyRef.current !== null) {
        return;
      }
      hydratedEventKeyRef.current = syncKey;
      setTitle(evt.title);
      setTitleValidationError(null);
      setDescription(evt.description || '');
      setCategory(evt.category);
      setCoverImageUrl(evt.coverImageUrl);
      setCoverImagePublicId(evt.coverImagePublicId || null);
      setStartAt(toInputValue(evt.startAt));
      setEndAt(toInputValue(evt.endAt));
      setTimezone(evt.timezone || DEFAULT_US_TIMEZONE);
      setIsTimezoneManuallySelected(true);
      setVenueName(evt.venueName || '');
      setVenueAddress(evt.venueAddress || '');
      setCity(evt.city || '');
      setCountry(evt.country || 'United States');
      setLatitude(evt.latitude ?? null);
      setLongitude(evt.longitude ?? null);
      setPlaceId(evt.placeId ?? null);
      setAgeRestriction(evt.ageRestriction || '18+');
      setDressCode(evt.dressCode || '');
      setCurrentStatus(evt.status as 'DRAFT' | 'PRE_LAUNCH' | 'PUBLISHED' | 'CANCELLED');

      if (evt.seriesId) {
        setIsRecurring(true);
      }

      if (evt.ticketTiers && evt.ticketTiers.length > 0) {
        const tierTz = evt.timezone || DEFAULT_US_TIMEZONE;
        setTicketTiers(
          evt.ticketTiers.map((tier) =>
            mapExistingTicketTierToForm(tier, tierTz, toInputValueInTimezone)
          )
        );
      } else {
        setTicketTiers([]);
      }
      setTierValidationErrors({});
      if (evt.galleryImages && Array.isArray(evt.galleryImages)) {
        setGalleryImages(evt.galleryImages);
      }
      if (evt.features && Array.isArray(evt.features)) {
        setFeatures(evt.features);
      }
      setYoutubeVideoUrl(evt.youtubeVideoUrl || '');
      const isInitialLoadForDraft =
        evt.status === 'DRAFT' && hydratedEventIdRef.current !== evt.id;
      hydratedEventIdRef.current = evt.id;
      if (evt.status === 'DRAFT') {
        if (isInitialLoadForDraft) {
          setShowOnExplore(true);
        }
      } else {
        setShowOnExplore(Boolean(evt.showOnExplore));
      }
      setHideGuestCount(evt.hideGuestCount !== undefined ? evt.hideGuestCount : false);
      setIsPasswordProtected(evt.isPasswordProtected !== undefined ? evt.isPasswordProtected : false);
      setPassword('');

      setHasUnsavedChanges(false);
    }
  }, [existingData]);

  useEffect(() => {
    if (!isEditing && startAt) {
      const d = new Date(startAt);
      if (!isNaN(d.getTime())) {
        const day = d.getDay();
        setRecurrenceWeekdays((prev) => (prev.length === 0 ? [day] : prev));
      }
    }
  }, [startAt, isEditing]);

  const addTicketTier = () => {
    setTicketTiers((prev) => [...prev, createEmptyTicketTier()]);
    setHasUnsavedChanges(true);
  };

  const removeTicketTier = (tempId: string) => {
    const tier = ticketTiers.find((t) => t.tempId === tempId);
    if (tier && tier.soldQuantity && tier.soldQuantity > 0) {
      showNotification(
        'error',
        `Ticket "${tier.name}" already has ${tier.soldQuantity} ticket sale(s) and cannot be deleted. You can hide it or disable ticket sales under Additional settings instead.`
      );
      return;
    }
    setTicketTiers((prev) => prev.filter((t) => t.tempId !== tempId));
    setTierValidationErrors((prev) => {
      if (!prev[tempId]) return prev;
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    setHasUnsavedChanges(true);
  };

  const updateTier = (tempId: string, field: keyof FormTicketTier, value: any) => {
    setTierValidationErrors((prev) => {
      if (!prev[tempId]) return prev;
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    setTicketTiers((prev) =>
      prev.map((tier) => {
        if (tier.tempId !== tempId) return tier;

        if (field === 'price') {
          const grossVal = value;
          let calculatedDisplay: number | '' = '';
          if (grossVal === '' || grossVal === undefined || grossVal === null) {
            calculatedDisplay = '';
          } else if (Number(grossVal) === 0) {
            calculatedDisplay = 0;
          } else {
            const grossCents = Math.round(Number(grossVal) * 100);
            calculatedDisplay = calculateDisplayPriceFromGross(grossCents) / 100;
          }
          return {
            ...tier,
            price: grossVal,
            displayPrice: calculatedDisplay,
          };
        }

        if (field === 'displayPrice') {
          const displayVal = value;
          let calculatedGross: number | '' = '';
          if (displayVal === '' || displayVal === undefined || displayVal === null) {
            calculatedGross = '';
          } else if (Number(displayVal) === 0) {
            calculatedGross = 0;
          } else {
            const displayCents = Math.round(Number(displayVal) * 100);
            if (displayCents >= MIN_PAID_DISPLAY_PRICE_CENTS) {
              calculatedGross = calculateGrossPriceFromDisplay(displayCents) / 100;
            } else {
              // Keep gross blank so positive sub-minimum display inputs (< MIN_PAID_DISPLAY_PRICE_CENTS) never coerce to $0 Free
              calculatedGross = '';
            }
          }
          return {
            ...tier,
            displayPrice: displayVal,
            price: calculatedGross,
          };
        }

        if (field === 'hasSalesPeriod' && !value) {
          return {
            ...tier,
            hasSalesPeriod: false,
            salesStartAt: '',
            salesEndAt: '',
          };
        }

        if (field === 'hasTicketValidity' && !value) {
          return {
            ...tier,
            hasTicketValidity: false,
            validityStartAt: '',
            validityEndAt: '',
          };
        }

        return { ...tier, [field]: value };
      })
    );
    setHasUnsavedChanges(true);
  };

  const handleCoverFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const validation = validateImageFile(file);
    if (!validation.valid) {
      const msg = validation.error || 'Please upload a valid image file.';
      setImageUploadError(msg);
      showNotification('error', msg);
      if (e.target) e.target.value = '';
      return;
    }

    setImageUploadError(null);
    setSelectedCoverRawFile(file);
    setCoverCropModalOpen(true);
    if (e.target) e.target.value = '';
  };

  const handleCancelCoverCrop = () => {
    setCoverCropModalOpen(false);
    setSelectedCoverRawFile(null);
  };

  const startCoverUpload = async (file: File, previewUrl: string) => {
    try {
      setIsUploadingImage(true);
      setImageUploadError(null);
      setCoverUploadProgress({
        state: 'uploading',
        filename: file.name,
        fileSizeBytes: file.size,
        previewUrl,
        loadedBytes: 0,
        totalBytes: file.size,
        percent: 0,
      });

      const controller = new AbortController();
      coverAbortControllerRef.current = controller;

      const result = await api.organizer.uploadCoverImage(
        file,
        (prog) => {
          setCoverUploadProgress((prev) => ({
            ...prev,
            loadedBytes: prog.loaded,
            totalBytes: prog.total,
            percent: prog.percent,
            state: prog.state,
          }));
        },
        controller.signal
      );

      setCoverImageUrl(result.secure_url);
      setCoverImagePublicId(result.public_id);
      setHasUnsavedChanges(true);
      setCoverUploadProgress((prev) => ({
        ...prev,
        state: 'success',
        percent: 100,
      }));
      showNotification('success', 'Artwork uploaded to Cloudinary successfully.');
    } catch (err: any) {
      if (coverAbortControllerRef.current?.signal.aborted) {
        setCoverUploadProgress({
          state: 'idle',
          filename: '',
          loadedBytes: 0,
          totalBytes: 0,
          percent: 0,
        });
        return;
      }
      const msg = err.message || 'Failed to upload image to Cloudinary.';
      setImageUploadError(msg);
      setCoverUploadProgress((prev) => ({
        ...prev,
        state: 'error',
        errorMessage: msg,
      }));
      showNotification('error', msg);
    } finally {
      setIsUploadingImage(false);
      coverAbortControllerRef.current = null;
    }
  };

  const handleConfirmCoverCrop = (croppedFile: File, previewUrl: string) => {
    setCoverCropModalOpen(false);
    setSelectedCoverRawFile(null);
    setCoverCroppedFile(croppedFile);
    startCoverUpload(croppedFile, previewUrl);
  };

  const handleRetryCoverUpload = () => {
    if (coverCroppedFile && coverUploadProgress.previewUrl) {
      startCoverUpload(coverCroppedFile, coverUploadProgress.previewUrl);
    }
  };

  const handleCancelCoverUpload = () => {
    if (coverAbortControllerRef.current) {
      coverAbortControllerRef.current.abort();
    }
    setCoverUploadProgress({
      state: 'idle',
      filename: '',
      loadedBytes: 0,
      totalBytes: 0,
      percent: 0,
    });
    setIsUploadingImage(false);
  };

  const handleGalleryFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (galleryImages.length >= 10) {
      const msg = 'Maximum limit of 10 gallery images reached.';
      setGalleryUploadError(msg);
      showNotification('error', msg);
      if (e.target) e.target.value = '';
      return;
    }

    const validation = validateImageFile(file);
    if (!validation.valid) {
      const msg = validation.error || 'Please upload a valid image file.';
      setGalleryUploadError(msg);
      showNotification('error', msg);
      if (e.target) e.target.value = '';
      return;
    }

    setGalleryUploadError(null);
    setSelectedGalleryRawFile(file);
    setGalleryCropModalOpen(true);
    if (e.target) e.target.value = '';
  };

  const handleCancelGalleryCrop = () => {
    setGalleryCropModalOpen(false);
    setSelectedGalleryRawFile(null);
  };

  const startGalleryUpload = async (file: File, previewUrl: string) => {
    try {
      setIsUploadingGallery(true);
      setGalleryUploadError(null);
      setGalleryUploadProgress({
        state: 'uploading',
        filename: file.name,
        fileSizeBytes: file.size,
        previewUrl,
        loadedBytes: 0,
        totalBytes: file.size,
        percent: 0,
      });

      const controller = new AbortController();
      galleryAbortControllerRef.current = controller;

      const result = await api.organizer.uploadImage(
        file,
        (prog) => {
          setGalleryUploadProgress((prev) => ({
            ...prev,
            loadedBytes: prog.loaded,
            totalBytes: prog.total,
            percent: prog.percent,
            state: prog.state,
          }));
        },
        controller.signal
      );

      setGalleryImages((prev) => [
        ...prev,
        {
          imageUrl: result.secure_url,
          publicId: result.public_id,
          displayOrder: prev.length,
        },
      ]);
      setHasUnsavedChanges(true);
      setGalleryUploadProgress((prev) => ({
        ...prev,
        state: 'success',
        percent: 100,
      }));
      showNotification('success', 'Gallery image uploaded successfully.');
    } catch (err: any) {
      if (galleryAbortControllerRef.current?.signal.aborted) {
        setGalleryUploadProgress({
          state: 'idle',
          filename: '',
          loadedBytes: 0,
          totalBytes: 0,
          percent: 0,
        });
        return;
      }
      const msg = err.message || 'Failed to upload gallery image.';
      setGalleryUploadError(msg);
      setGalleryUploadProgress((prev) => ({
        ...prev,
        state: 'error',
        errorMessage: msg,
      }));
      showNotification('error', msg);
    } finally {
      setIsUploadingGallery(false);
      galleryAbortControllerRef.current = null;
    }
  };

  const handleConfirmGalleryCrop = (croppedFile: File, previewUrl: string) => {
    setGalleryCropModalOpen(false);
    setSelectedGalleryRawFile(null);
    setGalleryCroppedFile(croppedFile);
    startGalleryUpload(croppedFile, previewUrl);
  };

  const handleRetryGalleryUpload = () => {
    if (galleryCroppedFile && galleryUploadProgress.previewUrl) {
      startGalleryUpload(galleryCroppedFile, galleryUploadProgress.previewUrl);
    }
  };

  const handleCancelGalleryUpload = () => {
    if (galleryAbortControllerRef.current) {
      galleryAbortControllerRef.current.abort();
    }
    setGalleryUploadProgress({
      state: 'idle',
      filename: '',
      loadedBytes: 0,
      totalBytes: 0,
      percent: 0,
    });
    setIsUploadingGallery(false);
  };

  const handleAddGalleryUrl = () => {
    const url = galleryUrlInput.trim();
    if (!url) return;
    if (galleryImages.length >= 10) {
      showNotification('error', 'Maximum limit of 10 gallery images reached.');
      return;
    }
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      showNotification('error', 'Please enter a valid HTTP or HTTPS image URL.');
      return;
    }
    setGalleryImages((prev) => [
      ...prev,
      {
        imageUrl: url,
        publicId: null,
        displayOrder: prev.length,
      },
    ]);
    setGalleryUrlInput('');
    setHasUnsavedChanges(true);
  };

  const removeGalleryImage = (index: number) => {
    setGalleryImages((prev) => prev.filter((_, i) => i !== index));
    setHasUnsavedChanges(true);
  };

  const moveGalleryImage = (index: number, direction: 'up' | 'down') => {
    setGalleryImages((prev) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const copy = [...prev];
      const temp = copy[index];
      copy[index] = copy[targetIndex];
      copy[targetIndex] = temp;
      return copy.map((img, i) => ({ ...img, displayOrder: i }));
    });
    setHasUnsavedChanges(true);
  };

  const handleFeatureImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedMimeTypes.includes(file.type)) {
      setFeatureUploadError('Please upload a valid image file (JPEG, PNG, or WebP).');
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setFeatureUploadError('Image exceeds 5MB limit.');
      return;
    }

    try {
      setIsUploadingFeatureImage(true);
      setFeatureUploadError(null);
      const res = await api.organizer.uploadImage(file);
      setNewFeatureImage(res.secure_url);
    } catch (err: any) {
      setFeatureUploadError(err.message || 'Failed to upload feature image.');
    } finally {
      setIsUploadingFeatureImage(false);
      if (e.target) e.target.value = '';
    }
  };

  const addFeature = () => {
    if (!newFeatureName.trim()) {
      showNotification('error', 'Feature name is required (e.g. performer, speaker, or sponsor name).');
      return;
    }
    if (features.length >= 50) {
      showNotification('error', 'Maximum limit of 50 features reached.');
      return;
    }
    setFeatures((prev) => [
      ...prev,
      {
        name: newFeatureName.trim(),
        type: newFeatureType,
        imageUrl: newFeatureImage.trim() || null,
        description: newFeatureDesc.trim() || null,
        displayOrder: prev.length,
      },
    ]);
    setNewFeatureName('');
    setNewFeatureType('PERFORMER');
    setNewFeatureImage('');
    setNewFeatureDesc('');
    setIsAddingFeature(false);
    setHasUnsavedChanges(true);
  };

  const removeFeature = (index: number) => {
    setFeatures((prev) => prev.filter((_, i) => i !== index));
    setHasUnsavedChanges(true);
  };

  const moveFeature = (index: number, direction: 'up' | 'down') => {
    setFeatures((prev) => {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const copy = [...prev];
      const temp = copy[index];
      copy[index] = copy[targetIndex];
      copy[targetIndex] = temp;
      return copy.map((feat, i) => ({ ...feat, displayOrder: i }));
    });
    setHasUnsavedChanges(true);
  };


  const toggleWeekday = (day: number) => {
    setRecurrenceWeekdays((prev) => {
      if (prev.includes(day)) {
        if (prev.length <= 1) {
          showNotification('error', 'At least one weekday must be selected for weekly recurrence.');
          return prev;
        }
        return prev.filter((d) => d !== day);
      } else {
        return [...prev, day].sort();
      }
    });
    setHasUnsavedChanges(true);
  };

  const occurrenceSchedulePreview = useMemo(() => {
    if (!isRecurring) return [];
    const startDate = new Date(startAt);
    const endDate = new Date(endAt);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) return [];
    const durationMs = Math.max(0, endDate.getTime() - startDate.getTime());

    const occurrences: Array<{ index: number; startAt: Date; endAt: Date }> = [];
    const maxCount = recurrenceEndType === 'count' ? Math.min(52, Math.max(1, Number(recurrenceCount) || 1)) : 52;
    const untilDate = recurrenceEndType === 'until' && recurrenceEndDate ? new Date(recurrenceEndDate) : null;

    let current = new Date(startDate.getTime());
    let count = 0;

    if (recurrenceFrequency === 'DAILY') {
      while (count < maxCount) {
        if (untilDate && current.getTime() > untilDate.getTime()) break;
        occurrences.push({
          index: count + 1,
          startAt: new Date(current.getTime()),
          endAt: new Date(current.getTime() + durationMs),
        });
        count++;
        current.setDate(current.getDate() + Math.max(1, Number(recurrenceInterval) || 1));
      }
    } else if (recurrenceFrequency === 'WEEKLY') {
      const targetWeekdays = recurrenceWeekdays.length > 0 ? recurrenceWeekdays : [startDate.getDay()];
      const cursor = new Date(startDate.getTime());
      let safetyCounter = 0;
      while (count < maxCount && safetyCounter < 400) {
        safetyCounter++;
        if (untilDate && cursor.getTime() > untilDate.getTime()) break;
        if (targetWeekdays.includes(cursor.getDay()) && cursor.getTime() >= startDate.getTime()) {
          occurrences.push({
            index: count + 1,
            startAt: new Date(cursor.getTime()),
            endAt: new Date(cursor.getTime() + durationMs),
          });
          count++;
        }
        cursor.setDate(cursor.getDate() + 1);
      }
    } else if (recurrenceFrequency === 'MONTHLY') {
      while (count < maxCount) {
        if (untilDate && current.getTime() > untilDate.getTime()) break;
        occurrences.push({
          index: count + 1,
          startAt: new Date(current.getTime()),
          endAt: new Date(current.getTime() + durationMs),
        });
        count++;
        current.setMonth(current.getMonth() + Math.max(1, Number(recurrenceInterval) || 1));
      }
    }

    return occurrences;
  }, [
    isRecurring,
    startAt,
    endAt,
    recurrenceFrequency,
    recurrenceInterval,
    recurrenceWeekdays,
    recurrenceEndType,
    recurrenceCount,
    recurrenceEndDate,
  ]);

  const detectedVideoId = useMemo(() => extractYouTubeVideoId(youtubeVideoUrl), [youtubeVideoUrl]);

  const validateStep = (stepNumber: WizardStep): boolean => {
    if (stepNumber === 1) {
      if (!title.trim() || title.trim().length < 2) {
        const msg = 'Event title is required (at least 2 non-whitespace characters).';
        setTitleValidationError(msg);
        showNotification('error', msg);
        return false;
      }
      setTitleValidationError(null);
      if (!coverImageUrl || !coverImageUrl.trim()) {
        showNotification('error', 'A cover artwork image or flyer is required.');
        return false;
      }
    } else if (stepNumber === 2) {
      const startMs = new Date(startAt).getTime();
      const endMs = new Date(endAt).getTime();
      if (isNaN(startMs) || isNaN(endMs)) {
        showNotification('error', 'Please provide valid start and end dates.');
        return false;
      }
      if (endMs <= startMs) {
        showNotification('error', 'Event end time must be after the start time.');
        return false;
      }
      if (!venueName.trim()) {
        showNotification('error', 'Venue or location name is required.');
        return false;
      }
      if (!city.trim()) {
        showNotification('error', 'City or destination is required.');
        return false;
      }
      if (isRecurring && !isEditing) {
        if (recurrenceInterval === '' || Number(recurrenceInterval) < 1) {
          showNotification('error', 'Recurrence interval must be at least 1.');
          return false;
        }
        if (recurrenceFrequency === 'WEEKLY' && recurrenceWeekdays.length === 0) {
          showNotification('error', 'Please select at least one weekday for weekly recurrence.');
          return false;
        }
        if (recurrenceEndType === 'count' && (recurrenceCount === '' || Number(recurrenceCount) < 1 || Number(recurrenceCount) > 52)) {
          showNotification('error', 'Recurrence count must be between 1 and 52 occurrences.');
          return false;
        }
        if (recurrenceEndType === 'until') {
          const untilMs = new Date(recurrenceEndDate).getTime();
          if (isNaN(untilMs) || untilMs <= startMs) {
            showNotification('error', 'Recurrence end date must be after the start date.');
            return false;
          }
        }
      }
    } else if (stepNumber === 3 && !isDetailsOnlyMode) {
      const validation = validateTicketTiers(ticketTiers, { requireAtLeastOne: true });
      setTierValidationErrors(validation.tierErrors);
      if (!validation.isValid) {
        showNotification('error', validation.summaryError || 'Please complete all required ticket fields.');
        return false;
      }
    }
    return true;
  };

  const handleNextStep = () => {
    if (validateStep(currentStep)) {
      if (currentStep < 4) {
        setCurrentStep((prev) => (prev + 1) as WizardStep);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  };

  const handlePrevStep = () => {
    if (currentStep > 1) {
      setCurrentStep((prev) => (prev - 1) as WizardStep);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const buildPayload = (statusOverride?: 'DRAFT' | 'PRE_LAUNCH' | 'PUBLISHED') => {
    const eventTz = timezone || DEFAULT_US_TIMEZONE;
    const formattedTiers = ticketTiers.map((tier) =>
      buildTicketTierPayload(tier, eventTz, toIsoValueInTimezone)
    );

    // Ticket-only Event Admins submit strictly ticket tier updates without event detail fields
    if (isTicketsOnlyMode) {
      return {
        ticketTiers: formattedTiers,
        ...((isEditing && existingData?.event?.seriesId) ? { applyToFuture } : {}),
      };
    }

    const fullDescription = doorPolicy.trim() && !description.includes(doorPolicy.trim())
      ? (description.trim() ? `${description.trim()}\n\nDoor Policy: ${doorPolicy.trim()}` : `Door Policy: ${doorPolicy.trim()}`)
      : description.trim();

    const recurrencePayload = isRecurring && !isEditing ? {
      frequency: recurrenceFrequency,
      interval: Math.max(1, Number(recurrenceInterval) || 1),
      byWeekday: recurrenceFrequency === 'WEEKLY' ? (recurrenceWeekdays.length ? recurrenceWeekdays : [new Date(startAt).getDay()]) : undefined,
      until: recurrenceEndType === 'until' ? toIsoValue(recurrenceEndDate) : undefined,
      count: recurrenceEndType === 'count' ? Math.max(1, Number(recurrenceCount) || 1) : undefined,
      timezone: timezone || DEFAULT_US_TIMEZONE,
    } : undefined;

    const payload: Record<string, any> = {
      title: title.trim(),
      description: fullDescription,
      category,
      coverImageUrl: coverImageUrl.trim(),
      coverImagePublicId: coverImagePublicId || null,
      venueName: venueName.trim() || '',
      venueAddress: venueAddress.trim() || '',
      city: city.trim() || '',
      country: country.trim() || 'United States',
      latitude: latitude ?? null,
      longitude: longitude ?? null,
      placeId: placeId ?? null,
      startAt: toIsoValue(startAt) || new Date().toISOString(),
      endAt: toIsoValue(endAt) || new Date(Date.now() + 86400000).toISOString(),
      timezone: timezone || DEFAULT_US_TIMEZONE,
      ageRestriction: ageRestriction || '18+',
      dressCode: dressCode.trim() || null,
      ...(canPublishOrUnpublish || !isEditing ? { status: statusOverride || currentStatus } : {}),
      ...(!isDetailsOnlyMode ? { ticketTiers: formattedTiers } : {}),
      recurrence: recurrencePayload,
      applyToFuture: (isEditing && existingData?.event?.seriesId) ? applyToFuture : undefined,
      galleryImages: galleryImages.map((img, i) => ({
        imageUrl: img.imageUrl,
        publicId: img.publicId || null,
        displayOrder: i,
      })),
      features: features.map((feat, i) => ({
        name: feat.name.trim(),
        type: feat.type,
        imageUrl: feat.imageUrl || null,
        imagePublicId: feat.imagePublicId || null,
        description: feat.description?.trim() || null,
        displayOrder: i,
      })),
      youtubeVideoUrl: youtubeVideoUrl.trim() || null,
      showOnExplore:
        (statusOverride || currentStatus) === 'DRAFT' ? false : showOnExplore,
      hideGuestCount,
      isPasswordProtected,
      ...(password.trim() ? { password: password.trim() } : {}),
    };

    return payload;
  };

  const loadSupportedCountriesIfNeeded = async () => {
    if (stripeSupportedCountries.length > 0) return;
    try {
      const res = await api.finance.getSupportedCountries();
      if (res?.countries && res.countries.length > 0) {
        setStripeSupportedCountries(res.countries);
      }
      if (res?.defaultCountry && !stripeAccountStatus?.country) {
        setStripeSelectedCountry(res.defaultCountry);
      }
    } catch {
      // Modal falls back cleanly to default supported countries list
    }
  };

  useEffect(() => {
    const isStripeReturn = searchParams.get('stripe_return') === 'true';
    const isStripeRefresh = searchParams.get('stripe_refresh') === 'true';
    if (!isStripeReturn && !isStripeRefresh) {
      handledStripeReturnRef.current = false;
      return;
    }
    if (!user || handledStripeReturnRef.current) {
      return;
    }

    handledStripeReturnRef.current = true;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('stripe_return');
    nextParams.delete('stripe_refresh');
    setSearchParams(nextParams, { replace: true });
    setCurrentStep(4);

    const recheckStripeReadiness = async () => {
      setIsCheckingStripeReadiness(true);
      try {
        const freshStatus = await api.finance.getStatus();
        if (!isMountedRef.current) return;
        setStripeAccountStatus(freshStatus);
        if (freshStatus.country) {
          setStripeSelectedCountry(freshStatus.country);
        }
        queryClient.invalidateQueries({ queryKey: ['finance-account-status'] });

        if (isStripeReadyForPaidPublishing(freshStatus)) {
          setShowStripeGateModal(false);
          setStripeGateNotice(null);
          setStripeGateError(null);
          showNotification(
            'success',
            'Stripe setup complete! Your account is ready — click Publish Live whenever you are ready to publish your event.'
          );
        } else {
          void loadSupportedCountriesIfNeeded();
          const notice = isStripeRefresh
            ? 'Your previous Stripe setup session expired before completion. Click Complete Stripe Setup to resume.'
            : freshStatus.requirements?.pendingVerification &&
              freshStatus.requirements.pendingVerification.length > 0
            ? 'Stripe is still reviewing your submitted details. Check back shortly or keep your event saved as a draft.'
            : 'Your Stripe setup is not complete yet. Finish the remaining Stripe verification steps to publish paid events, or keep your event saved as a draft.';
          setStripeGateError(null);
          setStripeGateNotice(notice);
          setShowStripeGateModal(true);
        }
      } catch (err: any) {
        if (!isMountedRef.current) return;
        if ((err?.statusCode || err?.status) === 401) {
          auth?.clearSessionState?.();
          return;
        }
        showNotification(
          'error',
          'Returned from Stripe, but we could not verify your account readiness right now. Please click Publish Live again in a moment.'
        );
      } finally {
        if (isMountedRef.current) {
          setIsCheckingStripeReadiness(false);
        }
      }
    };

    void recheckStripeReadiness();
  }, [user, searchParams, setSearchParams, queryClient, auth]);

  const validateBeforeSaveOrPublish = (
    publish: boolean,
    mode: 'draft' | 'pre_launch' | 'publish' = publish ? 'publish' : 'draft'
  ): string | null => {
    const willBePublic =
      mode === 'publish' ||
      mode === 'pre_launch' ||
      currentStatus === 'PUBLISHED' ||
      currentStatus === 'PRE_LAUNCH';

    if (isTicketsOnlyMode) {
      const ticketValidation = validateTicketTiers(ticketTiers, {
        requireAtLeastOne: willBePublic,
        requireVisibleForPublish: willBePublic,
      });
      setTierValidationErrors(ticketValidation.tierErrors);
      if (!ticketValidation.isValid) {
        return ticketValidation.summaryError || 'Please complete all required ticket fields.';
      }
      return null;
    }

    if (isUploadingImage || isUploadingGallery) {
      return 'Please wait for the image uploads to complete before saving.';
    }

    if (!coverImageUrl || !coverImageUrl.trim()) {
      return 'A cover artwork image is required for the event.';
    }

    if (coverImageUrl.startsWith('data:image/') && coverImageUrl !== existingData?.event?.coverImageUrl) {
      return 'Base64 image data cannot be newly uploaded. Please use the image upload option.';
    }

    const trimmedTitle = title.trim();
    if (!trimmedTitle || trimmedTitle.length < 2) {
      const msg =
        mode === 'publish'
          ? 'Event title must be at least 2 non-whitespace characters long to publish.'
          : mode === 'pre_launch'
          ? 'Event title must be at least 2 non-whitespace characters long to announce this event.'
          : 'Event title must be at least 2 non-whitespace characters before saving.';
      setTitleValidationError(msg);
      return msg;
    }
    setTitleValidationError(null);

    const startMs = new Date(startAt).getTime();
    const endMs = new Date(endAt).getTime();
    if (endMs <= startMs) {
      return 'Event end time must be after the start time.';
    }

    if (willBePublic) {
      const actionLabel = mode === 'pre_launch' ? 'announcing this event' : 'publishing';
      if (!venueName.trim()) {
        return `Venue name is required before ${actionLabel}.`;
      }
      if (!city.trim()) {
        return `City is required before ${actionLabel}.`;
      }
    }

    if (!isDetailsOnlyMode) {
      const ticketValidation = validateTicketTiers(ticketTiers, {
        requireAtLeastOne: willBePublic,
        requireVisibleForPublish: willBePublic,
      });
      setTierValidationErrors(ticketValidation.tierErrors);
      if (!ticketValidation.isValid) {
        return ticketValidation.summaryError || 'Please complete all required ticket fields.';
      }
    }

    return null;
  };

  const saveMutation = useMutation({
    mutationFn: async ({ publish, preLaunch }: { publish: boolean; preLaunch?: boolean }) => {
      if (isSubmittingRef.current) {
        throw new Error('Save or publication already in progress. Please wait.');
      }
      isSubmittingRef.current = true;

      try {
        const mode = publish ? 'publish' : preLaunch ? 'pre_launch' : 'draft';
        const validationError = validateBeforeSaveOrPublish(publish, mode);
        if (validationError) {
          throw new Error(validationError);
        }

        const statusOverride = publish ? 'PUBLISHED' : preLaunch ? 'PRE_LAUNCH' : undefined;
        const payload = buildPayload(statusOverride);
        const targetEventId = id || createdDraftIdRef.current;

        let savedEventId = targetEventId || undefined;
        if (targetEventId) {
          const res = await api.organizer.updateEvent(targetEventId, payload);
          savedEventId = res.event.id;
          if (publish && res.event.status !== 'PUBLISHED') {
            await api.organizer.publishEvent(savedEventId, isEditing ? applyToFuture : isRecurring);
          } else if (preLaunch && res.event.status !== 'PRE_LAUNCH') {
            await api.organizer.preLaunchEvent(savedEventId, {
              preLaunchSeries: isEditing ? applyToFuture : isRecurring,
              showOnExplore: payload.showOnExplore,
            });
          }
        } else {
          const res = await api.organizer.createEvent(payload);
          savedEventId = res.event.id;
          createdDraftIdRef.current = savedEventId;
          if (user?.role === 'ATTENDEE' && auth?.refreshUser) {
            await Promise.resolve(auth.refreshUser()).catch(() => null);
          }
          if (publish && res.event.status !== 'PUBLISHED') {
            await api.organizer.publishEvent(savedEventId, isRecurring);
          } else if (preLaunch && res.event.status !== 'PRE_LAUNCH') {
            await api.organizer.preLaunchEvent(savedEventId, {
              preLaunchSeries: isRecurring,
              showOnExplore: payload.showOnExplore,
            });
          }
        }

        return { eventId: savedEventId, published: publish, preLaunched: Boolean(preLaunch) };
      } catch (err) {
        isSubmittingRef.current = false;
        throw err;
      }
    },
    onSuccess: ({ eventId, published, preLaunched }) => {
      setHasUnsavedChanges(false);
      setShowStripeGateModal(false);
      setStripeGateError(null);
      setStripeGateNotice(null);
      queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-event', eventId] });
      queryClient.invalidateQueries({ queryKey: ['events'] });
      queryClient.invalidateQueries({ queryKey: ['homepage-events'] });
      queryClient.invalidateQueries({ queryKey: ['events-discover'] });
      queryClient.invalidateQueries({ queryKey: ['cities'] });
      queryClient.invalidateQueries({ queryKey: ['event'] });

      showNotification(
        'success',
        published
          ? isRecurring && !isEditing
            ? 'Recurring event series published live to Outside.vip discovery!'
            : 'Event published live to Outside.vip discovery!'
          : preLaunched
          ? isRecurring && !isEditing
            ? 'Recurring event series announced! Your public preview links are active while ticket sales remain disabled.'
            : 'Event announced! Your public preview page is live while ticket sales remain disabled.'
          : isRecurring && !isEditing
          ? 'Recurring event series saved as draft in PostgreSQL.'
          : currentStatus === 'PRE_LAUNCH'
          ? 'Pre-launch event changes saved.'
          : 'Event draft saved to PostgreSQL database.'
      );

      if (!isEditing && eventId) {
        // Keep isSubmittingRef.current = true during navigation to avoid any post-success re-triggering
        navigate(`/organizer/events/${eventId}/edit`, { replace: true });
      } else {
        isSubmittingRef.current = false;
        if (published) {
          setCurrentStatus('PUBLISHED');
        } else if (preLaunched) {
          setCurrentStatus('PRE_LAUNCH');
        }
      }
    },
    onError: (err: any) => {
      isSubmittingRef.current = false;
      if ((err?.statusCode || err?.status) === 401) {
        auth?.clearSessionState?.();
        return;
      }
      if (isStripeOnboardingIncompleteError(err)) {
        setStripeGateError(null);
        setStripeGateNotice(null);
        setShowStripeGateModal(true);
        void loadSupportedCountriesIfNeeded();
        void api.finance
          .getStatus()
          .then((status) => {
            setStripeAccountStatus(status);
            if (status.country) {
              setStripeSelectedCountry(status.country);
            }
          })
          .catch(() => {});
        return;
      }
      showNotification('error', err?.message || 'Failed to save event. Check fields and try again.');
    },
  });

  const handlePreLaunchClick = () => {
    if (
      isSubmittingRef.current ||
      saveMutation.isPending ||
      isCheckingStripeReadiness ||
      isAnyImageUploading
    ) {
      return;
    }

    const validationError = validateBeforeSaveOrPublish(true, 'pre_launch');
    if (validationError) {
      showNotification('error', validationError);
      return;
    }

    saveMutation.mutate({ publish: false, preLaunch: true });
  };

  const prepareOpenSalesModalForPreLaunch = async () => {
    const targetEventId = id || createdDraftIdRef.current;
    if (!targetEventId) return;

    setIsPreparingOpenSales(true);
    try {
      let modalSourceEvent = existingData?.event;

      // Save any pending editor changes while keeping PRE_LAUNCH status so the shared
      // Open Ticket Sales flow uses persisted tier IDs and the latest edited tiers/details.
      if (hasUnsavedChanges || !modalSourceEvent) {
        const res = await api.organizer.updateEvent(
          targetEventId,
          buildPayload('PRE_LAUNCH')
        );
        setHasUnsavedChanges(false);
        hydratedEventKeyRef.current = null;
        queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
        queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
        queryClient.invalidateQueries({ queryKey: ['organizer-event', res.event.id] });
        modalSourceEvent = {
          ...res.event,
          preLaunchBroadcastStatus:
            existingData?.event?.preLaunchBroadcastStatus ??
            res.event.preLaunchBroadcastStatus,
          preLaunchWaitlistActiveCount:
            existingData?.event?.preLaunchWaitlistActiveCount ??
            res.event.preLaunchWaitlistActiveCount,
          preLaunchWaitlistTotalCount:
            existingData?.event?.preLaunchWaitlistTotalCount ??
            res.event.preLaunchWaitlistTotalCount,
        };
      }

      setOpenSalesModalEvent({
        id: modalSourceEvent.id,
        title: modalSourceEvent.title,
        slug: modalSourceEvent.slug,
        seriesId: modalSourceEvent.seriesId,
        ticketTiers: modalSourceEvent.ticketTiers,
        preLaunchBroadcastStatus: modalSourceEvent.preLaunchBroadcastStatus,
        preLaunchWaitlistActiveCount: modalSourceEvent.preLaunchWaitlistActiveCount,
      });
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        auth?.clearSessionState?.();
        return;
      }
      showNotification(
        'error',
        err?.message || 'Failed to save your pre-launch changes before opening ticket sales.'
      );
    } finally {
      setIsPreparingOpenSales(false);
    }
  };

  const handlePublishClick = async () => {
    if (
      isSubmittingRef.current ||
      saveMutation.isPending ||
      isCheckingStripeReadiness ||
      isPreparingOpenSales ||
      isAnyImageUploading
    ) {
      return;
    }

    const validationError = validateBeforeSaveOrPublish(true);
    if (validationError) {
      showNotification('error', validationError);
      return;
    }

    // Free events (all visible tiers priced at $0) skip Stripe preflight and proceed directly
    if (!hasVisiblePaidTicketTier(ticketTiers)) {
      if (currentStatus === 'PRE_LAUNCH') {
        await prepareOpenSalesModalForPreLaunch();
        return;
      }
      saveMutation.mutate({ publish: true });
      return;
    }

    setIsCheckingStripeReadiness(true);
    try {
      const status = await api.finance.getStatus();
      setStripeAccountStatus(status);
      if (status.country) {
        setStripeSelectedCountry(status.country);
      }

      if (isStripeReadyForPaidPublishing(status)) {
        setIsCheckingStripeReadiness(false);
        if (currentStatus === 'PRE_LAUNCH') {
          await prepareOpenSalesModalForPreLaunch();
          return;
        }
        saveMutation.mutate({ publish: true });
        return;
      }

      setStripeGateError(null);
      setStripeGateNotice(
        status.connectionStatus === 'invalid_or_inaccessible'
          ? 'Your connected Stripe account is no longer accessible and must be reconnected before publishing.'
          : null
      );
      setShowStripeGateModal(true);
      void loadSupportedCountriesIfNeeded();
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        auth?.clearSessionState?.();
        return;
      }
      // Fall back to authoritative backend check on publish if preflight status read fails
      setIsCheckingStripeReadiness(false);
      if (currentStatus === 'PRE_LAUNCH') {
        await prepareOpenSalesModalForPreLaunch();
        return;
      }
      saveMutation.mutate({ publish: true });
      return;
    } finally {
      setIsCheckingStripeReadiness(false);
    }
  };

  const handleCompleteStripeSetup = async () => {
    if (isStartingStripeSetup || saveMutation.isPending || isSubmittingRef.current) {
      return;
    }

    const validationError = validateBeforeSaveOrPublish(false);
    if (validationError) {
      setStripeGateError(validationError);
      showNotification('error', validationError);
      return;
    }

    setIsStartingStripeSetup(true);
    setStripeGateError(null);

    let savedDraftId = id || createdDraftIdRef.current;

    try {
      // Preserve current event & ticket information (and PRE_LAUNCH state if active) before redirecting to Stripe
      const preservedStatus = currentStatus === 'PRE_LAUNCH' ? 'PRE_LAUNCH' : 'DRAFT';
      const draftPayload = buildPayload(preservedStatus);
      if (savedDraftId) {
        const res = await api.organizer.updateEvent(savedDraftId, draftPayload);
        savedDraftId = res.event.id;
      } else {
        const res = await api.organizer.createEvent(draftPayload);
        savedDraftId = res.event.id;
        createdDraftIdRef.current = savedDraftId;
        if (user?.role === 'ATTENDEE' && auth?.refreshUser) {
          await Promise.resolve(auth.refreshUser()).catch(() => null);
        }
      }

      setHasUnsavedChanges(false);
      queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-event', savedDraftId] });

      const origin =
        typeof window !== 'undefined' && window.location?.origin
          ? window.location.origin
          : 'https://outside.vip';
      const { returnUrl, refreshUrl } = buildEventEditStripeUrls(origin, savedDraftId);

      const isReconnect = stripeAccountStatus?.connectionStatus === 'invalid_or_inaccessible';
      const needsCountry = !stripeAccountStatus?.connected || isReconnect;

      const linkRes = await api.finance.createOnboardingLink({
        returnUrl,
        refreshUrl,
        ...(isReconnect ? { reconnect: true } : {}),
        ...(needsCountry ? { country: stripeSelectedCountry } : {}),
      });

      if (!linkRes?.url) {
        throw new Error(
          'Your event was saved as a draft, but we did not receive a Stripe setup link. Please try again.'
        );
      }

      window.location.href = linkRes.url;
    } catch (err: any) {
      if ((err?.statusCode || err?.status) === 401) {
        auth?.clearSessionState?.();
        setIsStartingStripeSetup(false);
        return;
      }

      let message = 'Could not start Stripe setup right now. Please try again.';
      if (err?.code === 'STRIPE_CONFIGURATION_UNAVAILABLE') {
        message =
          'Stripe Connect is currently being configured for this platform. Your event has been saved as a draft so you can return later.';
      } else if (err?.code === 'STRIPE_SERVICE_UNAVAILABLE') {
        message =
          'Stripe is temporarily unreachable. Your event has been saved as a draft — please try again in a moment.';
      } else if (err?.message) {
        message = err.message;
      }
      setStripeGateError(message);
      setIsStartingStripeSetup(false);
    }
  };

  const handleModalSaveAsDraft = () => {
    if (isStartingStripeSetup || saveMutation.isPending || isSubmittingRef.current) {
      return;
    }
    saveMutation.mutate({ publish: false });
  };

  const unpublishMutation = useMutation({
    mutationFn: async ({ unpublishSeries }: { unpublishSeries?: boolean }) => {
      if (!id) return;
      return api.organizer.unpublishEvent(id, unpublishSeries);
    },
    onSuccess: () => {
      setCurrentStatus('DRAFT');
      queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-event', id] });
      queryClient.invalidateQueries({ queryKey: ['events'] });
      queryClient.invalidateQueries({ queryKey: ['homepage-events'] });
      queryClient.invalidateQueries({ queryKey: ['events-discover'] });
      queryClient.invalidateQueries({ queryKey: ['cities'] });
      queryClient.invalidateQueries({ queryKey: ['event'] });
      showNotification('success', 'Event reverted to draft status. Hidden from discovery.');
    },
    onError: (err: any) => {
      showNotification('error', err?.message || 'Failed to unpublish event.');
    },
  });

  const cancelMutation = useMutation({
    mutationFn: async () => {
      if (!id) return;
      if (cancelSeriesMode && existingData?.event?.seriesId) {
        return api.organizer.cancelSeries(existingData.event.seriesId, cancelReason);
      } else {
        return api.organizer.cancelEvent(id, cancelReason);
      }
    },
    onSuccess: () => {
      setShowCancelModal(false);
      setCurrentStatus('CANCELLED');
      queryClient.invalidateQueries({ queryKey: ['organizer-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-events'] });
      queryClient.invalidateQueries({ queryKey: ['organizer-event', id] });
      queryClient.invalidateQueries({ queryKey: ['events'] });
      queryClient.invalidateQueries({ queryKey: ['homepage-events'] });
      queryClient.invalidateQueries({ queryKey: ['events-discover'] });
      queryClient.invalidateQueries({ queryKey: ['cities'] });
      queryClient.invalidateQueries({ queryKey: ['event'] });
      showNotification(
        'success',
        cancelSeriesMode
          ? 'Recurring event series has been cancelled.'
          : 'This event occurrence has been cancelled.'
      );
    },
    onError: (err: any) => {
      showNotification('error', err?.message || 'Failed to cancel event.');
    },
  });

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4">
        <div className="flex items-center gap-2.5 text-xs font-mono uppercase tracking-wider text-stone-500">
          <RefreshCw className="w-4 h-4 animate-spin text-stone-700" />
          <span>Loading Event Studio...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4">
        <AuthFormCard
          badgeText="Create Event"
          loginTitle="Sign In Required"
          loginSubtitle="Sign in and verify your email address to create, save drafts, and publish events on Outside.vip."
        />
      </div>
    );
  }

  if (user.emailVerified === false) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900">
        <EmailVerificationGate title="Verify Your Email to Create an Event" />
      </div>
    );
  }

  if (isEditing && isLoadingExisting) {
    return (
      <div className="min-h-screen bg-[#FAF8F5] text-stone-900 flex items-center justify-center p-4">
        <div className="flex items-center gap-3 text-xs font-mono text-stone-600">
          <RefreshCw className="w-5 h-5 animate-spin text-stone-900" />
          Loading experience draft...
        </div>
      </div>
    );
  }

  const combinedEarnings = calculateCombinedEarnings(
    ticketTiers.map((t) => ({
      priceInCents: Math.round((Number(t.price) || 0) * 100),
      capacity: Math.max(0, Number(t.totalCapacity) || 0),
    }))
  );

  const wizardSteps = [
    {
      number: 1 as WizardStep,
      title: 'Details & Artwork',
      shortLabel: '1. Details',
      subtitle: 'Title, category, story & flyer cover',
      icon: Sparkles,
    },
    {
      number: 2 as WizardStep,
      title: 'Date & Location',
      shortLabel: '2. Schedule',
      subtitle: 'Schedule, recurrence & venue',
      icon: Calendar,
    },
    {
      number: 3 as WizardStep,
      title: 'Tickets & Policies',
      shortLabel: '3. Tickets',
      subtitle: 'Tiers, capacity, pricing & rules',
      icon: Ticket,
    },
    {
      number: 4 as WizardStep,
      title: 'Discovery Preview',
      shortLabel: '4. Preview',
      subtitle: 'Discovery card, schedule & publish',
      icon: Eye,
    },
  ];

  return (
    <div className="min-h-screen bg-[#FAF8F5] text-stone-900 selection:bg-stone-900 selection:text-white pb-36">
      <div className="sticky top-0 z-40 bg-[#FAF8F5]/95 backdrop-blur-md border-b border-stone-200 shadow-2xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 sm:gap-4 min-w-0">
            <Link
              to="/organizer"
              className="p-2 rounded-lg bg-white hover:bg-stone-100 text-stone-600 hover:text-stone-900 border border-stone-300 transition-colors shrink-0 shadow-2xs"
              title="Return to Organizer Dashboard"
            >
              <ArrowLeft className="w-4 h-4" />
            </Link>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-display font-black text-sm sm:text-base text-stone-900 truncate max-w-[180px] sm:max-w-md">
                  {title.trim() || 'New Event Draft'}
                </span>
                {currentStatus === 'PUBLISHED' ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-emerald-50 text-emerald-700 border border-emerald-300 font-bold shrink-0">
                    Live
                  </span>
                ) : currentStatus === 'PRE_LAUNCH' ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-indigo-50 text-indigo-700 border border-indigo-300 font-bold shrink-0">
                    Pre-launch
                  </span>
                ) : currentStatus === 'CANCELLED' ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-rose-50 text-rose-700 border border-rose-300 font-bold shrink-0">
                    Cancelled
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-amber-50 text-amber-700 border border-amber-300 font-bold shrink-0">
                    Draft
                  </span>
                )}
                {existingData?.event?.seriesId && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-blue-50 text-blue-700 border border-blue-300 font-bold shrink-0 flex items-center gap-1">
                    <Repeat className="w-3 h-3" />
                    Series
                  </span>
                )}
                {hasUnsavedChanges && (
                  <span className="text-[10px] font-mono text-stone-500 italic hidden md:inline">
                    • Unsaved changes
                  </span>
                )}
              </div>
              <div className="text-[11px] text-stone-500 font-mono hidden sm:flex items-center gap-2">
                {isTicketsOnlyMode ? (
                  <span>Ticket Management Mode</span>
                ) : isReadOnlyEditor ? (
                  <span>Read-Only Event Overview</span>
                ) : (
                  <>
                    <span>Four-Step Wizard</span>
                    <span>•</span>
                    <span>Step {activeStep} of 4: {wizardSteps[activeStep - 1].title}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {id && (
              <Link
                to={`/organizer/events/${id}/preview`}
                className="hidden sm:inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white hover:bg-stone-100 text-stone-700 hover:text-stone-900 border border-stone-300 text-xs font-mono font-semibold transition-colors shadow-2xs"
                title="Preview Event in Public Layout"
              >
                <Eye className="w-3.5 h-3.5 text-stone-500" />
                <span>Public View</span>
              </Link>
            )}

            {canSaveChanges && (
              <button
                type="button"
                onClick={() => saveMutation.mutate({ publish: false })}
                disabled={saveMutation.isPending || isAnyImageUploading || isSubmittingRef.current}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-white hover:bg-stone-100 text-stone-900 border border-stone-300 text-xs font-mono font-semibold transition-colors disabled:opacity-50 shadow-2xs"
              >
                <Save className="w-3.5 h-3.5 text-stone-500" />
                <span>
                  {saveMutation.isPending
                    ? 'Saving...'
                    : isTicketsOnlyMode
                    ? 'Save Tickets'
                    : currentStatus === 'PRE_LAUNCH' || (currentStatus === 'PUBLISHED' && !canPublishOrUnpublish)
                    ? 'Save Changes'
                    : 'Save Draft'}
                </span>
              </button>
            )}

            {canPublishOrUnpublish && (
              currentStatus === 'PUBLISHED' ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => unpublishMutation.mutate({})}
                    disabled={unpublishMutation.isPending || isAnyImageUploading}
                    className="px-3 py-2 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700 border border-stone-300 text-xs font-mono font-semibold transition-colors disabled:opacity-50 shadow-2xs"
                  >
                    Unpublish
                  </button>
                  <button
                    type="button"
                    onClick={() => saveMutation.mutate({ publish: false })}
                    disabled={saveMutation.isPending || isAnyImageUploading || isSubmittingRef.current}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-stone-900 hover:bg-black text-white font-semibold text-xs font-mono uppercase tracking-wider transition-all duration-200 shadow-2xs disabled:opacity-50"
                  >
                    Update Live
                  </button>
                </div>
              ) : currentStatus === 'PRE_LAUNCH' ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => unpublishMutation.mutate({})}
                    disabled={unpublishMutation.isPending || isAnyImageUploading}
                    className="px-3 py-2 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700 border border-stone-300 text-xs font-mono font-semibold transition-colors disabled:opacity-50 shadow-2xs"
                  >
                    Unpublish
                  </button>
                  <button
                    type="button"
                    data-testid="header-publish-btn"
                    onClick={handlePublishClick}
                    disabled={
                      saveMutation.isPending ||
                      isCheckingStripeReadiness ||
                      isPreparingOpenSales ||
                      isAnyImageUploading ||
                      isSubmittingRef.current
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-stone-900 hover:bg-black text-white font-semibold text-xs font-mono uppercase tracking-wider transition-all duration-200 shadow-2xs disabled:opacity-50"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>
                      {isCheckingStripeReadiness
                        ? 'Checking...'
                        : isPreparingOpenSales
                        ? 'Saving...'
                        : saveMutation.isPending
                        ? 'Publishing...'
                        : 'Publish & Open Sales'}
                    </span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="header-pre-launch-btn"
                    onClick={handlePreLaunchClick}
                    disabled={
                      saveMutation.isPending ||
                      isCheckingStripeReadiness ||
                      isAnyImageUploading ||
                      isSubmittingRef.current
                    }
                    className="hidden sm:inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-300 font-semibold text-xs font-mono uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>Announce Event</span>
                  </button>
                  <button
                    type="button"
                    data-testid="header-publish-btn"
                    onClick={handlePublishClick}
                    disabled={
                      saveMutation.isPending ||
                      isCheckingStripeReadiness ||
                      isAnyImageUploading ||
                      isSubmittingRef.current
                    }
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-stone-900 hover:bg-black text-white font-semibold text-xs font-mono uppercase tracking-wider transition-all duration-200 shadow-2xs disabled:opacity-50"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>
                      {isCheckingStripeReadiness
                        ? 'Checking...'
                        : saveMutation.isPending
                        ? 'Publishing...'
                        : isRecurring && !isEditing
                        ? 'Publish Series'
                        : 'Publish Live'}
                    </span>
                  </button>
                </div>
              )
            )}
          </div>
        </div>
      </div>

      {notification && (
        <div className="max-w-7xl mx-auto px-4 mt-6">
          <div
            className={`p-4 rounded-xl border text-xs font-medium flex items-center justify-between gap-3 shadow-2xs ${
              notification.type === 'success'
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-rose-50 border-rose-300 text-rose-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {notification.type === 'success' ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
              ) : (
                <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
              )}
              <span>{notification.message}</span>
            </div>
            <button onClick={() => setNotification(null)} className="text-stone-500 hover:text-stone-900">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {!isTicketsOnlyMode && !isReadOnlyEditor && (
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-6">
          <div className="bg-white border border-stone-200 rounded-xl p-4 sm:p-5 shadow-xs">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
              {wizardSteps.map((step) => {
                const StepIcon = step.icon;
                const isActive = activeStep === step.number;
                const isPassed = activeStep > step.number;
                return (
                  <button
                    key={step.number}
                    type="button"
                    onClick={() => {
                      if (isPassed || validateStep(activeStep)) {
                        setCurrentStep(step.number);
                      }
                    }}
                    className={`flex items-center gap-3 p-3 rounded-lg text-left transition-all ${
                      isActive
                        ? 'bg-stone-900 text-white shadow-xs'
                        : isPassed
                        ? 'bg-stone-100/80 hover:bg-stone-200/70 text-stone-900'
                        : 'bg-transparent text-stone-400 hover:text-stone-600'
                    }`}
                  >
                    <div
                      className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-xs font-mono font-bold transition-colors ${
                        isActive
                          ? 'bg-white text-stone-900'
                          : isPassed
                          ? 'bg-emerald-600 text-white'
                          : 'border border-stone-300 text-stone-500'
                      }`}
                    >
                      {isPassed ? <Check className="w-4 h-4 stroke-[3]" /> : step.number}
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-mono font-bold uppercase tracking-wider truncate flex items-center gap-1.5">
                        <StepIcon className="w-3.5 h-3.5 shrink-0 hidden sm:inline" />
                        <span>{step.title}</span>
                      </div>
                      <div
                        className={`text-[10px] font-sans truncate hidden sm:block ${
                          isActive ? 'text-stone-300' : 'text-stone-500'
                        }`}
                      >
                        {step.subtitle}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-6">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          <aside className="lg:col-span-3 space-y-4 lg:sticky lg:top-24 order-2 lg:order-1">
            <div className="bg-white rounded-xl border border-stone-200 p-5 space-y-4 shadow-xs">
              {!isTicketsOnlyMode && !isReadOnlyEditor && (
                <>
                  <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 font-bold border-b border-stone-100 pb-2">
                    Wizard Navigation
                  </div>

                  <div className="space-y-1.5">
                    {wizardSteps.map((step) => {
                      const Icon = step.icon;
                      const isActive = activeStep === step.number;
                      return (
                        <button
                          key={step.number}
                          type="button"
                          onClick={() => {
                            if (activeStep > step.number || validateStep(activeStep)) {
                              setCurrentStep(step.number);
                            }
                          }}
                          className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-mono text-left transition-colors ${
                            isActive
                              ? 'bg-stone-900 text-white font-bold'
                              : 'text-stone-600 hover:text-stone-900 hover:bg-stone-100'
                          }`}
                        >
                          <div className="flex items-center gap-2.5">
                            <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-white' : 'text-stone-400'}`} />
                            <span>{step.number}. {step.title}</span>
                          </div>
                          {activeStep > step.number && (
                            <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              <div className="pt-3 border-t border-stone-200/80 space-y-2 text-[11px] font-mono text-stone-500">
                <div className="flex justify-between">
                  <span>Schedule Type:</span>
                  <span className="text-stone-900 font-bold">
                    {isRecurring ? `Recurring (${occurrenceSchedulePreview.length} dates)` : 'Single Event'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Ticket Tiers:</span>
                  <span className="text-stone-900 font-bold">{ticketTiers.length}</span>
                </div>
                <div className="flex justify-between">
                  <span>Total Capacity:</span>
                  <span className="text-stone-900 font-bold">
                    {ticketTiers.reduce((acc, t) => acc + (Number(t.totalCapacity) || 0), 0)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Display Price (From):</span>
                  <span className="text-stone-900 font-bold">
                    {(() => {
                      const minDisplay = computeVisibleMinDisplayPrice(ticketTiers);
                      if (minDisplay === null) return '—';
                      return minDisplay === 0 ? 'Free' : `$${minDisplay.toFixed(2)}`;
                    })()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Est. Gross (Sold Out):</span>
                  <span className="text-emerald-600 font-bold">
                    {formatCents(combinedEarnings.totalProjectedEarningsInCents)}
                  </span>
                </div>
              </div>

              {canAccessFinance && (
                <div className="pt-3 border-t border-stone-200/80">
                  <Link
                    to="/organizer/finance"
                    className="flex items-center justify-between text-[11px] font-mono text-stone-600 hover:text-stone-900 p-2 rounded-lg bg-stone-50 hover:bg-stone-100 transition-colors"
                  >
                    <span className="font-semibold">Finance & Payout Settings</span>
                    <ChevronRight className="w-3.5 h-3.5 text-stone-400" />
                  </Link>
                </div>
              )}

              {isEditing && currentStatus !== 'CANCELLED' && (canCancelOccurrence || canCancelSeries) && (
                <div className="pt-2 border-t border-stone-200/80">
                  {canCancelOccurrence && (
                    <button
                      type="button"
                      onClick={() => {
                        setCancelSeriesMode(false);
                        setCancelReason('');
                        setShowCancelModal(true);
                      }}
                      className="w-full py-1.5 text-center text-[11px] font-mono text-rose-600 hover:text-rose-800 hover:bg-rose-50 rounded transition-colors"
                    >
                      Cancel Event Occurrence
                    </button>
                  )}
                  {canCancelSeries && (
                    <button
                      type="button"
                      onClick={() => {
                        setCancelSeriesMode(true);
                        setCancelReason('');
                        setShowCancelModal(true);
                      }}
                      className="w-full mt-1 py-1.5 text-center text-[11px] font-mono text-rose-700 hover:text-rose-900 hover:bg-rose-50 rounded transition-colors font-bold"
                    >
                      Cancel Entire Series
                    </button>
                  )}
                </div>
              )}
            </div>
          </aside>

          <main className="lg:col-span-9 space-y-6 order-1 lg:order-2">
            {isReadOnlyEditor && (
              <div className="bg-white rounded-xl border border-stone-200/90 p-6 sm:p-8 space-y-4 shadow-xs">
                <div className="flex items-start gap-3">
                  <Shield className="w-5 h-5 text-stone-700 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <h2 className="text-lg font-display font-black text-stone-900 uppercase tracking-tight">
                      Event Actions Only
                    </h2>
                    <p className="text-xs text-stone-600 font-sans leading-relaxed">
                      You do not have permission to edit event details or ticket tiers for this event.
                      {canCancelOccurrence && currentStatus !== 'CANCELLED'
                        ? ' You can cancel this event occurrence using the action below.'
                        : ''}
                    </p>
                  </div>
                </div>
                {canCancelOccurrence && currentStatus !== 'CANCELLED' && (
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setCancelSeriesMode(false);
                        setCancelReason('');
                        setShowCancelModal(true);
                      }}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs"
                    >
                      <Ban className="w-4 h-4" />
                      <span>Cancel Event Occurrence</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {!isReadOnlyEditor && canEditDetails && activeStep === 1 && (
              <div className="bg-white rounded-xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
                <div>
                  <div className="flex items-center gap-2 text-stone-500 text-xs font-mono uppercase tracking-wider font-semibold">
                    <span>Step 1 of 4</span>
                    <span>•</span>
                    <span>Basic Details & Visual Identity</span>
                  </div>
                  <h2 className="text-xl sm:text-2xl font-display font-black text-stone-900 uppercase tracking-tight mt-1">
                    Event Details & Artwork
                  </h2>
                  <p className="text-xs text-stone-500 mt-1 font-sans">
                    Establish your experience's headline, category for discovery filters, description narrative, and high-impact cover flyer.
                  </p>
                </div>

                <div className="space-y-5">
                  <div>
                    <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                      Event Title <span className="text-rose-600">*</span>
                    </label>
                    <input
                      type="text"
                      data-testid="event-title-input"
                      aria-invalid={Boolean(titleValidationError)}
                      placeholder="e.g. AFTERLIFE: Mirage Season Opening"
                      value={title}
                      onChange={(e) => {
                        const nextTitle = e.target.value;
                        setTitle(nextTitle);
                        if (titleValidationError && nextTitle.trim().length >= 2) {
                          setTitleValidationError(null);
                        }
                        setHasUnsavedChanges(true);
                      }}
                      className={`w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border text-stone-900 placeholder-stone-400 text-sm focus:outline-none focus:bg-white transition-colors ${
                        titleValidationError
                          ? 'border-rose-400 focus:border-rose-600'
                          : 'border-stone-300 focus:border-stone-900'
                      }`}
                    />
                    {titleValidationError && (
                      <p
                        role="alert"
                        data-testid="event-title-error"
                        className="mt-1.5 text-xs font-medium text-rose-600"
                      >
                        {titleValidationError}
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                      Category & Experience Genre <span className="text-rose-600">*</span>
                    </label>
                    <select
                      value={category}
                      onChange={(e) => {
                        setCategory(e.target.value as EventCategory);
                        setHasUnsavedChanges(true);
                      }}
                      className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-sm focus:outline-none focus:border-stone-900 focus:bg-white transition-colors cursor-pointer"
                    >
                      <option value="MUSIC">Live Music</option>
                      <option value="FESTIVAL">Festival</option>
                      <option value="NIGHTLIFE">Nightlife & Rave</option>
                      <option value="TECH">Tech Summit</option>
                      <option value="ARTS_CULTURE">Arts & Culture</option>
                      <option value="FOOD_DRINK">Food & Drink</option>
                      <option value="SPORTS">Sports & Outdoor</option>
                      <option value="COMMUNITY">Community</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                      Full Description & Experience Narrative
                    </label>
                    <textarea
                      rows={5}
                      placeholder="Lineup, stage schedule, immersive installations, curated mixology, audio architecture, parking details..."
                      value={description}
                      onChange={(e) => {
                        setDescription(e.target.value);
                        setHasUnsavedChanges(true);
                      }}
                      className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-sm focus:outline-none focus:border-stone-900 focus:bg-white transition-colors leading-relaxed font-sans"
                    />
                  </div>

                  <div className="pt-4 border-t border-stone-200">
                    <div>
                      <h3 className="text-sm font-display font-black text-stone-900 uppercase tracking-tight">
                        Cover Artwork & Flyer Poster <span className="text-rose-600">*</span>
                      </h3>
                      <p className="text-xs text-stone-500 mt-0.5 font-sans">
                        Upload a high-resolution 4:5 portrait poster, supply an image URL, or select from curated Outside.vip presets.
                      </p>
                    </div>

                    <div className="mt-4 space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                          <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                            Direct Image URL
                          </label>
                          <input
                            type="url"
                            placeholder="https://..."
                            value={coverImageUrl}
                            onChange={(e) => {
                              setCoverImageUrl(e.target.value);
                              setCoverImagePublicId(null);
                              setImageUploadError(null);
                              setHasUnsavedChanges(true);
                            }}
                            className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-xs focus:outline-none focus:border-stone-900 focus:bg-white transition-colors font-mono"
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="flyer-file-upload"
                            className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5 cursor-pointer"
                          >
                            Upload Local Flyer (Max 15MB)
                          </label>
                          <label
                            htmlFor="flyer-file-upload"
                            className={`w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-dashed text-xs font-mono flex items-center justify-center gap-2 transition-colors ${
                              isAnyImageUploading
                                ? 'border-stone-400 text-stone-400 cursor-not-allowed bg-stone-100'
                                : 'border-stone-300 hover:border-stone-900 text-stone-700 hover:text-stone-900 cursor-pointer'
                            }`}
                          >
                            <Upload className="w-4 h-4 text-stone-600" />
                            <span>
                              {isUploadingImage
                                ? 'Uploading Flyer...'
                                : 'Choose Local File (JPEG, PNG, WebP)'}
                            </span>
                            <input
                              id="flyer-file-upload"
                              type="file"
                              accept="image/jpeg,image/png,image/webp"
                              disabled={isAnyImageUploading}
                              onClick={(e) => {
                                (e.target as HTMLInputElement).value = '';
                              }}
                              onChange={handleCoverFileSelect}
                              className="sr-only"
                            />
                          </label>

                          {coverUploadProgress.state !== 'idle' && (
                            <div className="mt-2.5">
                              <UploadProgressCard
                                info={coverUploadProgress}
                                onRetry={handleRetryCoverUpload}
                                onCancel={handleCancelCoverUpload}
                                onDismiss={() =>
                                  setCoverUploadProgress({
                                    state: 'idle',
                                    filename: '',
                                    loadedBytes: 0,
                                    totalBytes: 0,
                                    percent: 0,
                                  })
                                }
                                title="Cover Artwork Upload"
                              />
                            </div>
                          )}

                          {imageUploadError && coverUploadProgress.state === 'idle' && (
                            <p className="mt-1.5 text-[11px] font-mono text-rose-600 flex items-center gap-1">
                              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>{imageUploadError}</span>
                            </p>
                          )}
                        </div>
                      </div>

                      <div>
                        <span className="text-[11px] font-mono text-stone-500 block mb-2">
                          Or select from curated Outside.vip event aesthetics:
                        </span>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                          {PRESET_COVERS.map((preset) => (
                            <button
                              key={preset.name}
                              type="button"
                              disabled={isAnyImageUploading}
                              onClick={() => {
                                if (isAnyImageUploading) return;
                                setCoverImageUrl(preset.url);
                                setCoverImagePublicId(null);
                                setImageUploadError(null);
                                setCoverUploadProgress({
                                  state: 'idle',
                                  filename: '',
                                  loadedBytes: 0,
                                  totalBytes: 0,
                                  percent: 0,
                                });
                                setHasUnsavedChanges(true);
                              }}
                              className={`p-2 rounded-lg border text-left space-y-1.5 transition-all disabled:opacity-50 ${
                                coverImageUrl === preset.url
                                  ? 'bg-stone-50 border-stone-900 ring-2 ring-stone-900'
                                  : 'bg-white border-stone-200 hover:border-stone-400'
                              }`}
                            >
                              <div className="aspect-[4/5] rounded overflow-hidden bg-stone-900">
                                <img
                                  src={preset.url}
                                  alt={preset.name}
                                  className="w-full h-full object-cover"
                                />
                              </div>
                              <span className="text-[11px] font-mono text-stone-700 font-bold block truncate">
                                {preset.name}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>

                      {coverImageUrl && (
                        <div className="space-y-1.5 pt-2">
                          <span className="text-xs font-mono text-stone-500">Active Artwork Preview:</span>
                          <EventCoverImage
                            src={coverImageUrl}
                            alt="Cover Preview"
                            mode="natural"
                            maxNaturalHeroHeight={420}
                            containerClassName="rounded-xl bg-stone-100 border border-stone-200 max-w-lg"
                          >
                            <div className="absolute bottom-3 right-3 z-10 px-3 py-1 rounded bg-black/80 backdrop-blur-md text-[11px] font-mono text-white border border-white/20 flex items-center gap-1.5">
                              {coverImagePublicId && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>}
                              {coverImagePublicId ? 'Cloudinary Hosted Flyer' : 'Active Flyer Preview'}
                            </div>
                          </EventCoverImage>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="pt-6 border-t border-stone-200 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-display font-black text-stone-900 uppercase tracking-tight flex items-center gap-2">
                          <ImageIcon className="w-4 h-4 text-stone-700" />
                          <span>Event Image Gallery (Optional)</span>
                        </h3>
                        <p className="text-xs text-stone-500 mt-0.5 font-sans">
                          Upload up to 10 photos showcasing the venue atmosphere, production, and crowd experience.
                        </p>
                      </div>
                      <span className="px-2.5 py-0.5 rounded text-[11px] font-mono font-bold bg-stone-100 text-stone-700 border border-stone-200">
                        {galleryImages.length} / 10 Images
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label
                          htmlFor="gallery-file-upload"
                          className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5 cursor-pointer"
                        >
                          Upload Gallery Image (Cloudinary)
                        </label>
                        <label
                          htmlFor="gallery-file-upload"
                          className={`w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-dashed text-xs font-mono flex items-center justify-center gap-2 transition-colors ${
                            isAnyImageUploading || galleryImages.length >= 10
                              ? 'border-stone-300 text-stone-400 cursor-not-allowed bg-stone-100'
                              : 'border-stone-300 hover:border-stone-900 text-stone-700 hover:text-stone-900 cursor-pointer'
                          }`}
                        >
                          <Upload className="w-4 h-4 text-stone-600" />
                          <span>
                            {isUploadingGallery
                              ? 'Uploading to Gallery...'
                              : galleryImages.length >= 10
                              ? 'Max 10 Images Reached'
                              : 'Choose Photo (JPEG, PNG, WebP)'}
                          </span>
                          <input
                            id="gallery-file-upload"
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            disabled={isAnyImageUploading || galleryImages.length >= 10}
                            onClick={(e) => {
                              (e.target as HTMLInputElement).value = '';
                            }}
                            onChange={handleGalleryFileSelect}
                            className="sr-only"
                          />
                        </label>

                        {galleryUploadProgress.state !== 'idle' && (
                          <div className="mt-2.5">
                            <UploadProgressCard
                              info={galleryUploadProgress}
                              onRetry={handleRetryGalleryUpload}
                              onCancel={handleCancelGalleryUpload}
                              onDismiss={() =>
                                setGalleryUploadProgress({
                                  state: 'idle',
                                  filename: '',
                                  loadedBytes: 0,
                                  totalBytes: 0,
                                  percent: 0,
                                })
                              }
                              title="Gallery Image Upload"
                            />
                          </div>
                        )}

                        {galleryUploadError && galleryUploadProgress.state === 'idle' && (
                          <p className="mt-1.5 text-[11px] font-mono text-rose-600 flex items-center gap-1">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>{galleryUploadError}</span>
                          </p>
                        )}
                      </div>

                      <div>
                        <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                          Or Add via Image URL
                        </label>
                        <div className="flex gap-2">
                          <input
                            type="url"
                            placeholder="https://images.unsplash.com/..."
                            value={galleryUrlInput}
                            disabled={galleryImages.length >= 10 || isAnyImageUploading}
                            onChange={(e) => setGalleryUrlInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddGalleryUrl();
                              }
                            }}
                            className="flex-1 px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-xs focus:outline-none focus:border-stone-900 focus:bg-white transition-colors font-mono disabled:opacity-50"
                          />
                          <button
                            type="button"
                            onClick={handleAddGalleryUrl}
                            disabled={!galleryUrlInput.trim() || galleryImages.length >= 10 || isAnyImageUploading}
                            className="px-3 py-2 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold disabled:opacity-40 transition-colors shrink-0"
                          >
                            Add
                          </button>
                        </div>
                      </div>
                    </div>

                    {galleryImages.length > 0 ? (
                      <div className="space-y-2 pt-2">
                        <span className="text-xs font-mono text-stone-500">
                          Reorder or Remove Gallery Images (first images appear prominently):
                        </span>
                        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                          {galleryImages.map((img, idx) => (
                            <div
                              key={img.imageUrl + idx}
                              className="group relative rounded-lg overflow-hidden border border-stone-200 bg-stone-900 aspect-[4/3] shadow-xs"
                            >
                              <img
                                src={img.imageUrl}
                                alt={`Gallery ${idx + 1}`}
                                className="w-full h-full object-cover transition-transform group-hover:scale-105 duration-300"
                              />

                              <div className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/75 backdrop-blur-xs text-[10px] font-mono text-white font-bold">
                                #{idx + 1}
                              </div>

                              <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5 p-1">
                                <button
                                  type="button"
                                  disabled={idx === 0}
                                  onClick={() => moveGalleryImage(idx, 'up')}
                                  title="Move earlier"
                                  className="w-7 h-7 rounded bg-white/90 hover:bg-white text-stone-900 flex items-center justify-center disabled:opacity-30 disabled:cursor-not-allowed shadow-xs transition-colors"
                                >
                                  <ArrowLeft className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === galleryImages.length - 1}
                                  onClick={() => moveGalleryImage(idx, 'down')}
                                  title="Move later"
                                  className="w-7 h-7 rounded bg-white/90 hover:bg-white text-stone-900 flex items-center justify-center disabled:opacity-30 disabled:cursor-not-allowed shadow-xs transition-colors"
                                >
                                  <ChevronRight className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => removeGalleryImage(idx)}
                                  title="Remove image"
                                  className="w-7 h-7 rounded bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center shadow-xs transition-colors"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="p-4 rounded-lg bg-[#FAF8F5] border border-stone-200 text-center text-xs font-mono text-stone-500">
                        No gallery photos added yet. Upload up to 10 photos to enrich your event page.
                      </div>
                    )}
                  </div>
                </div>

                <div className="pt-6 border-t border-stone-200 flex items-center justify-between">
                  <div className="text-xs font-mono text-stone-500">
                    Step 1 of 4 completed
                  </div>
                  <button
                    type="button"
                    onClick={handleNextStep}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs"
                  >
                    <span>Next: Date & Location</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}

            {!isReadOnlyEditor && canEditDetails && activeStep === 2 && (
              <div className="bg-white rounded-xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
                <div>
                  <div className="flex items-center gap-2 text-stone-500 text-xs font-mono uppercase tracking-wider font-semibold">
                    <span>Step 2 of 4</span>
                    <span>•</span>
                    <span>Timing, Recurrence & Physical Venue</span>
                  </div>
                  <h2 className="text-xl sm:text-2xl font-display font-black text-stone-900 uppercase tracking-tight mt-1">
                    Date & Location
                  </h2>
                  <p className="text-xs text-stone-500 mt-1 font-sans">
                    Configure event start/end schedule, recurrence rules for series, and physical location coordinates.
                  </p>
                </div>

                {isEditing && existingData?.event?.seriesId && (
                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-2 text-xs">
                    <div className="flex items-center gap-2 text-blue-900 font-mono font-bold">
                      <Repeat className="w-4 h-4" />
                      <span>This event is part of a recurring series (Occurrence #{existingData.event.occurrenceIndex || 1})</span>
                    </div>
                    <p className="text-blue-700 font-sans">
                      You are editing this individual occurrence. You can choose whether changes apply to this occurrence only, or propagate to all future occurrences in this series.
                    </p>
                    <label className="flex items-center gap-2 pt-1 font-mono text-blue-950 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={applyToFuture}
                        onChange={(e) => setApplyToFuture(e.target.checked)}
                        className="rounded border-blue-400 text-blue-600 focus:ring-blue-500 h-4 w-4"
                      />
                      <span className="font-semibold">Apply date/venue updates to all future occurrences in this series</span>
                    </label>
                  </div>
                )}

                <div className="space-y-6">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                        Starts At <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="datetime-local"
                        value={startAt}
                        onChange={(e) => {
                          setStartAt(e.target.value);
                          setHasUnsavedChanges(true);
                        }}
                        className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-sm focus:outline-none focus:border-stone-900 focus:bg-white transition-colors font-mono"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                        Ends At <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="datetime-local"
                        value={endAt}
                        onChange={(e) => {
                          setEndAt(e.target.value);
                          setHasUnsavedChanges(true);
                        }}
                        className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-sm focus:outline-none focus:border-stone-900 focus:bg-white transition-colors font-mono"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="block text-xs font-mono uppercase text-stone-700 font-bold">
                        Event Timezone
                      </label>
                      <span className="text-[11px] font-mono text-stone-400">
                        Auto-detected from venue or customize
                      </span>
                    </div>
                    <select
                      value={timezone}
                      onChange={(e) => {
                        setTimezone(e.target.value);
                        setIsTimezoneManuallySelected(true);
                        setHasUnsavedChanges(true);
                      }}
                      className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-sm focus:outline-none focus:border-stone-900 focus:bg-white transition-colors cursor-pointer"
                    >
                      {TIMEZONE_GROUPS.map((group) => (
                        <optgroup key={group.groupName} label={group.groupName}>
                          {group.options.map((opt) => (
                            <option key={opt.iana} value={opt.iana}>
                              {formatTimezoneDisplay(opt.iana, new Date(startAt || Date.now()))}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                      {!TIMEZONE_GROUPS.some((g) => g.options.some((o) => o.iana === timezone)) && (
                        <optgroup label="Custom / Other">
                          <option value={timezone}>{timezone}</option>
                        </optgroup>
                      )}
                    </select>
                  </div>

                  {!isEditing && (
                    <div className="pt-4 border-t border-stone-200 space-y-4">
                      <div className="flex items-center justify-between p-4 rounded-xl bg-stone-50 border border-stone-200">
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <Repeat className="w-4 h-4 text-stone-800" />
                            <span className="font-display font-black text-sm uppercase text-stone-900">
                              Recurring Series Schedule
                            </span>
                          </div>
                          <p className="text-xs text-stone-500 font-sans">
                            Automatically generate individual occurrences on a daily, weekly, or monthly schedule with isolated ticket inventories.
                          </p>
                        </div>
                        <label className="relative inline-flex items-center cursor-pointer shrink-0">
                          <input
                            type="checkbox"
                            checked={isRecurring}
                            onChange={(e) => {
                              setIsRecurring(e.target.checked);
                              setHasUnsavedChanges(true);
                            }}
                            className="sr-only peer"
                          />
                          <div className="w-11 h-6 bg-stone-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-stone-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-stone-900"></div>
                        </label>
                      </div>

                      {isRecurring && (
                        <div className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-5">
                          <div>
                            <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-2">
                              Recurrence Frequency
                            </label>
                            <div className="grid grid-cols-3 gap-2">
                              {(['DAILY', 'WEEKLY', 'MONTHLY'] as RecurrenceFrequency[]).map((freq) => (
                                <button
                                  key={freq}
                                  type="button"
                                  onClick={() => {
                                    setRecurrenceFrequency(freq);
                                    setHasUnsavedChanges(true);
                                  }}
                                  className={`py-2 px-3 rounded-lg text-xs font-mono font-bold transition-all text-center ${
                                    recurrenceFrequency === freq
                                      ? 'bg-stone-900 text-white shadow-2xs'
                                      : 'bg-white border border-stone-200 text-stone-600 hover:text-stone-900'
                                  }`}
                                >
                                  {freq}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div>
                              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                                Repeat Every
                              </label>
                              <div className="flex items-center gap-2">
                                <NumericInput
                                  value={recurrenceInterval}
                                  onChange={(val) => {
                                    setRecurrenceInterval(val);
                                    setHasUnsavedChanges(true);
                                  }}
                                  min={1}
                                  max={30}
                                  step={1}
                                  allowDecimals={false}
                                  placeholder="1"
                                  className="w-24 px-3 py-2 rounded-lg bg-white border border-stone-300 text-stone-900 text-sm font-mono focus:outline-none focus:border-stone-900"
                                />
                                <span className="text-xs font-mono text-stone-600">
                                  {recurrenceFrequency === 'DAILY'
                                    ? (Number(recurrenceInterval) || 1) > 1 ? 'days' : 'day'
                                    : recurrenceFrequency === 'WEEKLY'
                                    ? (Number(recurrenceInterval) || 1) > 1 ? 'weeks' : 'week'
                                    : (Number(recurrenceInterval) || 1) > 1 ? 'months' : 'month'}
                                </span>
                              </div>
                            </div>

                            <div>
                              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                                Series End Condition
                              </label>
                              <div className="flex items-center gap-4 pt-1">
                                <label className="inline-flex items-center gap-1.5 text-xs font-mono cursor-pointer">
                                  <input
                                    type="radio"
                                    name="recurrenceEndType"
                                    checked={recurrenceEndType === 'count'}
                                    onChange={() => {
                                      setRecurrenceEndType('count');
                                      setHasUnsavedChanges(true);
                                    }}
                                    className="text-stone-900 focus:ring-stone-900"
                                  />
                                  <span>After Occurrence Count</span>
                                </label>
                                <label className="inline-flex items-center gap-1.5 text-xs font-mono cursor-pointer">
                                  <input
                                    type="radio"
                                    name="recurrenceEndType"
                                    checked={recurrenceEndType === 'until'}
                                    onChange={() => {
                                      setRecurrenceEndType('until');
                                      setHasUnsavedChanges(true);
                                    }}
                                    className="text-stone-900 focus:ring-stone-900"
                                  />
                                  <span>On Specific Date</span>
                                </label>
                              </div>
                            </div>
                          </div>

                          {recurrenceFrequency === 'WEEKLY' && (
                            <div>
                              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                                Applicable Weekdays
                              </label>
                              <div className="flex flex-wrap gap-2">
                                {WEEKDAY_NAMES.map((wd) => {
                                  const isSelected = recurrenceWeekdays.includes(wd.value);
                                  return (
                                    <button
                                      key={wd.value}
                                      type="button"
                                      onClick={() => toggleWeekday(wd.value)}
                                      className={`px-3 py-1.5 rounded-lg text-xs font-mono transition-colors font-semibold ${
                                        isSelected
                                          ? 'bg-stone-900 text-white'
                                          : 'bg-white border border-stone-200 text-stone-600 hover:border-stone-400'
                                      }`}
                                    >
                                      {wd.label}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {recurrenceEndType === 'count' ? (
                            <div>
                              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                                Number of Occurrences (Max 52)
                              </label>
                              <div className="flex items-center gap-2">
                                <NumericInput
                                  value={recurrenceCount}
                                  onChange={(val) => {
                                    setRecurrenceCount(val);
                                    setHasUnsavedChanges(true);
                                  }}
                                  min={1}
                                  max={52}
                                  step={1}
                                  allowDecimals={false}
                                  placeholder="10"
                                  className="w-24 px-3 py-2 rounded-lg bg-white border border-stone-300 text-stone-900 text-sm font-mono focus:outline-none focus:border-stone-900"
                                />
                                <span className="text-xs font-mono text-stone-600">scheduled events</span>
                              </div>
                            </div>
                          ) : (
                            <div>
                              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                                Repeat Until Date
                              </label>
                              <input
                                type="datetime-local"
                                value={recurrenceEndDate}
                                onChange={(e) => {
                                  setRecurrenceEndDate(e.target.value);
                                  setHasUnsavedChanges(true);
                                }}
                                className="w-full sm:w-72 px-3 py-2 rounded-lg bg-white border border-stone-300 text-stone-900 text-sm font-mono focus:outline-none focus:border-stone-900"
                              />
                            </div>
                          )}

                          <div className="pt-3 border-t border-stone-200">
                            <div className="flex items-center justify-between mb-2">
                              <span className="text-xs font-mono uppercase font-bold text-stone-700 flex items-center gap-1.5">
                                <Clock className="w-3.5 h-3.5 text-stone-500" />
                                <span>Generated Schedule Preview ({occurrenceSchedulePreview.length} Occurrences)</span>
                              </span>
                              <span className="text-[10px] font-mono text-stone-500">
                                Timezone: {timezone}
                              </span>
                            </div>

                            <div className="max-h-48 overflow-y-auto space-y-1.5 p-3 rounded-lg bg-white border border-stone-200 text-xs font-mono">
                              {occurrenceSchedulePreview.map((occ) => (
                                <div
                                  key={occ.index}
                                  className="flex items-center justify-between py-1 px-2 rounded hover:bg-stone-50 text-stone-700"
                                >
                                  <div className="flex items-center gap-2">
                                    <span className="w-6 text-stone-400 font-bold">#{occ.index}</span>
                                    <span>
                                      {occ.startAt.toLocaleDateString('en-US', {
                                        weekday: 'short',
                                        month: 'short',
                                        day: 'numeric',
                                        year: 'numeric',
                                      })}
                                    </span>
                                  </div>
                                  <span className="text-stone-500 text-[11px]">
                                    {occ.startAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })} -{' '}
                                    {occ.endAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
                                  </span>
                                </div>
                              ))}
                            </div>
                            <p className="text-[11px] font-sans text-stone-500 mt-2">
                              Each occurrence receives isolated ticket tiers, orders, capacity reservations, and attendee check-in QR scanner support.
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="pt-4 border-t border-stone-200">
                    <LocationAutocompleteInput
                      value={{
                        venueName,
                        venueAddress,
                        city,
                        country,
                        latitude,
                        longitude,
                        placeId,
                      }}
                      onTimezoneSuggested={(suggestedTz) => {
                        if (!isTimezoneManuallySelected && suggestedTz) {
                          setTimezone(suggestedTz);
                        }
                      }}
                      onChange={(loc) => {
                        setVenueName(loc.venueName);
                        setVenueAddress(loc.venueAddress);
                        setCity(loc.city);
                        setCountry(loc.country);
                        setLatitude(loc.latitude);
                        setLongitude(loc.longitude);
                        setPlaceId(loc.placeId);
                        setHasUnsavedChanges(true);
                      }}
                    />
                  </div>
                </div>

                <div className="pt-6 border-t border-stone-200 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={handlePrevStep}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 font-mono text-xs font-semibold transition-colors shadow-2xs"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>Back: Details & Artwork</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleNextStep}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs"
                  >
                    <span>Next: Tickets & Policies</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}

            {!isReadOnlyEditor && activeStep === 3 && (
              <div className="bg-white rounded-xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
                <div>
                  <div className="flex items-center gap-2 text-stone-500 text-xs font-mono uppercase tracking-wider font-semibold">
                    {isTicketsOnlyMode ? (
                      <span>Ticket Tier Management</span>
                    ) : (
                      <>
                        <span>Step 3 of 4</span>
                        <span>•</span>
                        <span>Pricing, Capacity & Door Policies</span>
                      </>
                    )}
                  </div>
                  <h2 className="text-xl sm:text-2xl font-display font-black text-stone-900 uppercase tracking-tight mt-1">
                    {isTicketsOnlyMode ? 'Ticket Tiers' : 'Tickets & Policies'}
                  </h2>
                  <p className="text-xs text-stone-500 mt-1 font-sans">
                    {isTicketsOnlyMode
                      ? 'Configure ticket tiers, pricing, inventory limits, and tier visibility. Event details, schedule, and publishing controls require additional permissions.'
                      : 'Configure ticket tiers, prices, inventory limits, and attendee admission policies.'}
                  </p>
                </div>

                {canManageTickets ? (
                  <TicketTierEditorSection
                    ticketTiers={ticketTiers}
                    timezone={timezone || DEFAULT_US_TIMEZONE}
                    tierErrors={tierValidationErrors}
                    onAddTier={addTicketTier}
                    onRemoveTier={removeTicketTier}
                    onUpdateTier={updateTier}
                  />
                ) : (
                  <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 text-xs text-stone-600 font-sans space-y-1">
                    <div className="font-mono uppercase font-bold text-stone-800 text-[11px]">
                      Ticket Tiers Locked ({ticketTiers.length} existing)
                    </div>
                    <p>
                      Editing ticket tiers requires the Manage Ticket Tiers permission. Your changes to event details and policies will preserve existing ticket tiers unchanged.
                    </p>
                  </div>
                )}

                {canEditDetails && (
                  <div className="pt-6 border-t border-stone-200 space-y-4">
                    <div>
                      <h3 className="text-sm font-display font-black text-stone-900 uppercase tracking-tight">
                        Attendee Guidelines & Door Policies
                      </h3>
                      <p className="text-xs text-stone-500 mt-0.5 font-sans">
                        Clear admission rules displayed to attendees on the checkout and event pages.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                          Age Restriction
                        </label>
                        <select
                          value={ageRestriction}
                          onChange={(e) => {
                            setAgeRestriction(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-sm focus:outline-none focus:border-stone-900 cursor-pointer"
                        >
                          <option value="All Ages">All Ages</option>
                          <option value="18+">18+ (Valid Photo ID Required)</option>
                          <option value="21+">21+ (Strict ID Enforcement)</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                          Dress Code Guideline
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Minimalist Black / Cocktail Attire"
                          value={dressCode}
                          onChange={(e) => {
                            setDressCode(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-sm focus:outline-none focus:border-stone-900"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5">
                        Door Policy & Entry Rules
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Valid government ID required, strict 10 PM gate lock, no outside drinks"
                        value={doorPolicy}
                        onChange={(e) => {
                          setDoorPolicy(e.target.value);
                          setHasUnsavedChanges(true);
                        }}
                        className="w-full px-3.5 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-sm focus:outline-none focus:border-stone-900"
                      />
                    </div>
                  </div>
                )}

                <div className="pt-6 border-t border-stone-200 flex items-center justify-between">
                  {isTicketsOnlyMode ? (
                    <div className="w-full flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => saveMutation.mutate({ publish: false })}
                        disabled={saveMutation.isPending || isSubmittingRef.current}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                      >
                        <Save className="w-4 h-4" />
                        <span>{saveMutation.isPending ? 'Saving...' : 'Save Ticket Changes'}</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={handlePrevStep}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 font-mono text-xs font-semibold transition-colors shadow-2xs"
                      >
                        <ChevronLeft className="w-4 h-4" />
                        <span>Back: Date & Location</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleNextStep}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs"
                      >
                        <span>Next: Discovery Preview</span>
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            {!isReadOnlyEditor && canEditDetails && activeStep === 4 && (
              <div className="bg-white rounded-xl border border-stone-200/90 p-6 sm:p-8 space-y-6 shadow-xs">
                <div>
                  <div className="flex items-center gap-2 text-stone-500 text-xs font-mono uppercase tracking-wider font-semibold">
                    <span>Step 4 of 4</span>
                    <span>•</span>
                    <span>Final Verification & Discovery Appearance</span>
                  </div>
                  <h2 className="text-xl sm:text-2xl font-display font-black text-stone-900 uppercase tracking-tight mt-1">
                    Discovery Preview
                  </h2>
                  <p className="text-xs text-stone-500 mt-1 font-sans">
                    Review your public discovery card and recurrence schedule before publishing live to Outside.vip catalogue.
                  </p>
                </div>

                {currentStatus === 'PRE_LAUNCH' && existingData?.event?.slug && (
                  <div
                    data-testid="pre-launch-public-link-banner"
                    className="p-4 rounded-xl border border-indigo-200 bg-indigo-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="text-xs font-mono font-bold uppercase text-indigo-900 flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-indigo-600" />
                        <span>Pre-launch Public Link Active</span>
                      </div>
                      <p className="text-[11px] font-mono text-indigo-800 truncate">
                        {typeof window !== 'undefined' ? window.location.origin : 'https://outside.vip'}/events/{existingData.event.slug}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const url = `${typeof window !== 'undefined' ? window.location.origin : 'https://outside.vip'}/events/${existingData.event.slug}`;
                        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                          void navigator.clipboard.writeText(url);
                        }
                        setCopiedPreLaunchLink(true);
                        setTimeout(() => setCopiedPreLaunchLink(false), 2000);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-mono font-semibold shrink-0 transition-colors"
                    >
                      {copiedPreLaunchLink ? 'Copied!' : 'Copy Public Link'}
                    </button>
                  </div>
                )}

                <div className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-4">
                  <div className="flex items-center gap-2">
                    <Shield className="w-4 h-4 text-stone-700" />
                    <span className="font-display font-black text-sm uppercase text-stone-900">
                      Page & Access Settings
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-4 rounded-lg bg-white border border-stone-200 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-mono font-bold uppercase text-stone-900 flex items-center gap-1.5">
                          <Globe className="w-3.5 h-3.5 text-stone-600" />
                          <span>Show on Explore</span>
                        </span>
                        <label className="relative inline-flex items-center cursor-pointer">
                          <input
                            type="checkbox"
                            data-testid="show-on-explore-toggle"
                            aria-label="Show on Explore"
                            checked={showOnExplore}
                            onChange={(e) => {
                              setShowOnExplore(e.target.checked);
                              setHasUnsavedChanges(true);
                            }}
                            className="sr-only peer"
                          />
                          <div className="w-9 h-5 bg-stone-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-stone-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-stone-900"></div>
                        </label>
                      </div>
                      <p className="text-[11px] text-stone-500 font-sans leading-normal">
                        {currentStatus === 'DRAFT'
                          ? 'Draft events always remain private while saved as Draft. When you announce or publish this event, Show on Explore defaults to ON — turn it off for a direct-link-only page.'
                          : 'When enabled, Pre-launch and Published occurrences appear in Outside.vip Discover and search. When disabled, the event remains accessible via its direct link.'}
                      </p>
                    </div>

                    <div className="p-4 rounded-lg bg-white border border-stone-200 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-mono font-bold uppercase text-stone-900 flex items-center gap-1.5">
                          <Users className="w-3.5 h-3.5 text-stone-600" />
                          <span>Hide Guest Count</span>
                        </span>
                        <label className="relative inline-flex items-center cursor-pointer">
                          <input
                            type="checkbox"
                            checked={hideGuestCount}
                            onChange={(e) => {
                              setHideGuestCount(e.target.checked);
                              setHasUnsavedChanges(true);
                            }}
                            className="sr-only peer"
                          />
                          <div className="w-9 h-5 bg-stone-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-stone-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-stone-900"></div>
                        </label>
                      </div>
                      <p className="text-[11px] text-stone-500 font-sans leading-normal">
                        Keep attendee numbers confidential. When enabled, confirmed guest counters are omitted from the public event page.
                      </p>
                    </div>
                  </div>

                  <div className="p-4 rounded-lg bg-white border border-stone-200 space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Lock className="w-4 h-4 text-stone-700" />
                        <div>
                          <span className="text-xs font-mono font-bold uppercase text-stone-900 block">
                            Password-Protected Event
                          </span>
                          <span className="text-[11px] text-stone-500 font-sans">
                            Require an access password before unlocking full event details and ticket purchasing.
                          </span>
                        </div>
                      </div>
                      <label className="relative inline-flex items-center cursor-pointer shrink-0">
                        <input
                          type="checkbox"
                          checked={isPasswordProtected}
                          onChange={(e) => {
                            setIsPasswordProtected(e.target.checked);
                            setHasUnsavedChanges(true);
                          }}
                          className="sr-only peer"
                        />
                        <div className="w-9 h-5 bg-stone-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-stone-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-stone-900"></div>
                      </label>
                    </div>

                    {isPasswordProtected && (
                      <div className="pt-2 border-t border-stone-100 max-w-md">
                        <label
                          htmlFor="event-protection-password"
                          className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1.5"
                        >
                          {isEditing && existingData?.event?.isPasswordProtected
                            ? 'Update Password (leave blank to keep current)'
                            : 'Set Access Password'} <span className="text-rose-600">*</span>
                        </label>
                        <PasswordInput
                          id="event-protection-password"
                          placeholder={
                            isEditing && existingData?.event?.isPasswordProtected
                              ? '•••••••• (Enter new password to change)'
                              : 'Enter secret event password'
                          }
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value);
                            setHasUnsavedChanges(true);
                          }}
                          className="w-full pl-3.5 pr-11 py-2.5 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 placeholder-stone-400 text-xs focus:outline-none focus:border-stone-900 focus:bg-white transition-colors font-mono"
                        />
                        <p className="text-[10px] font-mono text-stone-500 mt-1">
                          Protected with secure bcrypt encryption. Never exposed in URLs or frontend code.
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                <div className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Video className="w-4 h-4 text-stone-700" />
                      <span className="font-display font-black text-sm uppercase text-stone-900">
                        Featured YouTube Video (Optional)
                      </span>
                    </div>
                    {detectedVideoId && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono uppercase bg-emerald-100 text-emerald-800 font-bold flex items-center gap-1">
                        <Check className="w-3 h-3" />
                        <span>Valid YouTube Link</span>
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-stone-500 font-sans">
                    Embed an official festival aftermovie, DJ set, speaker keynote, or promotional teaser on your event page.
                  </p>

                  <div className="max-w-xl">
                    <div className="flex gap-2">
                      <input
                        type="url"
                        placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..."
                        value={youtubeVideoUrl}
                        onChange={(e) => {
                          setYoutubeVideoUrl(e.target.value);
                          setHasUnsavedChanges(true);
                        }}
                        className="flex-1 px-3.5 py-2.5 rounded-lg bg-white border border-stone-300 text-stone-900 placeholder-stone-400 text-xs focus:outline-none focus:border-stone-900 transition-colors font-mono"
                      />
                      {youtubeVideoUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            setYoutubeVideoUrl('');
                            setHasUnsavedChanges(true);
                          }}
                          className="px-3 py-2 rounded-lg bg-stone-200 hover:bg-stone-300 text-stone-700 text-xs font-mono font-semibold transition-colors"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    {youtubeVideoUrl && !detectedVideoId && (
                      <p className="mt-1.5 text-[11px] font-mono text-rose-600 flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                        <span>Please enter a valid YouTube video URL (watch, youtu.be, or shorts).</span>
                      </p>
                    )}
                  </div>

                  {detectedVideoId && (
                    <div className="mt-3 max-w-md aspect-video rounded-lg overflow-hidden border border-stone-300 bg-black">
                      <iframe
                        src={getYouTubeEmbedUrl(detectedVideoId)}
                        title="YouTube Video Preview"
                        className="w-full h-full border-0"
                        allow="accelerometer; encrypted-media; gyroscope; picture-in-picture"
                        allowFullScreen
                      />
                    </div>
                  )}
                </div>

                <div className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <Sparkles className="w-4 h-4 text-stone-700" />
                        <span className="font-display font-black text-sm uppercase text-stone-900">
                          Event Features & Lineup ({features.length})
                        </span>
                      </div>
                      <p className="text-xs text-stone-500 mt-0.5 font-sans">
                        Highlight headline performers, keynote speakers, event hosts, brand sponsors, or other features.
                      </p>
                    </div>

                    {!isAddingFeature && (
                      <button
                        type="button"
                        onClick={() => setIsAddingFeature(true)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold shadow-2xs transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Feature</span>
                      </button>
                    )}
                  </div>

                  {isAddingFeature && (
                    <div className="p-4 rounded-xl border border-stone-300 bg-white space-y-3 shadow-xs">
                      <div className="text-xs font-mono font-bold uppercase text-stone-900 pb-1 border-b border-stone-100 flex items-center justify-between">
                        <span>New Event Feature</span>
                        <button
                          type="button"
                          onClick={() => setIsAddingFeature(false)}
                          className="text-stone-400 hover:text-stone-700"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                            Name <span className="text-rose-600">*</span>
                          </label>
                          <input
                            type="text"
                            placeholder="e.g. John Summit, Red Bull, Dr. Jane Doe"
                            value={newFeatureName}
                            onChange={(e) => setNewFeatureName(e.target.value)}
                            className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-xs focus:outline-none focus:border-stone-900 font-sans"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                            Category / Type <span className="text-rose-600">*</span>
                          </label>
                          <select
                            value={newFeatureType}
                            onChange={(e) => setNewFeatureType(e.target.value as EventFeatureType)}
                            className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-xs focus:outline-none focus:border-stone-900 font-mono cursor-pointer"
                          >
                            <option value="PERFORMER">Performer / Artist</option>
                            <option value="SPONSOR">Sponsor / Partner</option>
                            <option value="SPEAKER">Speaker / Panelist</option>
                            <option value="HOST">Host / MC</option>
                            <option value="OTHER">Other Special Feature</option>
                          </select>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                            Image / Logo URL
                          </label>
                          <input
                            type="url"
                            placeholder="https://..."
                            value={newFeatureImage}
                            onChange={(e) => setNewFeatureImage(e.target.value)}
                            className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-xs focus:outline-none focus:border-stone-900 font-mono"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                            Or Upload Local Photo / Logo
                          </label>
                          <label className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-dashed border-stone-300 hover:border-stone-900 text-stone-700 text-xs font-mono flex items-center justify-center gap-1.5 cursor-pointer transition-colors">
                            {isUploadingFeatureImage ? (
                              <>
                                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                <span>Uploading...</span>
                              </>
                            ) : (
                              <>
                                <Upload className="w-3.5 h-3.5" />
                                <span>Upload Logo (JPEG, PNG, WebP)</span>
                              </>
                            )}
                            <input
                              type="file"
                              accept="image/jpeg,image/png,image/webp"
                              disabled={isUploadingFeatureImage}
                              onChange={handleFeatureImageFileChange}
                              className="sr-only"
                            />
                          </label>
                          {featureUploadError && (
                            <p className="text-[10px] text-rose-600 mt-1 font-mono">{featureUploadError}</p>
                          )}
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] font-mono uppercase text-stone-700 font-bold mb-1">
                          Short Description / Role (Optional)
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Headline Performer, Official Energy Drink Partner, Keynote Speaker"
                          value={newFeatureDesc}
                          onChange={(e) => setNewFeatureDesc(e.target.value)}
                          className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-stone-900 text-xs focus:outline-none focus:border-stone-900 font-sans"
                        />
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setIsAddingFeature(false)}
                          className="px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 font-mono text-xs font-semibold"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={addFeature}
                          disabled={!newFeatureName.trim() || isUploadingFeatureImage}
                          className="px-4 py-1.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold disabled:opacity-40"
                        >
                          Save Feature
                        </button>
                      </div>
                    </div>
                  )}

                  {features.length > 0 ? (
                    <div className="space-y-2">
                      {features.map((feat, idx) => (
                        <div
                          key={feat.name + idx}
                          className="p-3 rounded-lg bg-white border border-stone-200 flex flex-wrap items-center justify-between gap-3 text-xs"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            {feat.imageUrl ? (
                              <img
                                src={feat.imageUrl}
                                alt={feat.name}
                                className="w-10 h-10 rounded-full object-cover border border-stone-200 shrink-0"
                              />
                            ) : (
                              <div className="w-10 h-10 rounded-full bg-stone-100 border border-stone-200 flex items-center justify-center font-mono font-bold text-stone-600 shrink-0">
                                {feat.name.charAt(0).toUpperCase()}
                              </div>
                            )}
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-stone-900 truncate">{feat.name}</span>
                                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-stone-100 text-stone-700 border border-stone-200">
                                  {feat.type}
                                </span>
                              </div>
                              {feat.description && (
                                <p className="text-stone-500 text-[11px] truncate font-sans">{feat.description}</p>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveFeature(idx, 'up')}
                              title="Move up"
                              className="p-1 rounded text-stone-500 hover:text-stone-900 disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === features.length - 1}
                              onClick={() => moveFeature(idx, 'down')}
                              title="Move down"
                              className="p-1 rounded text-stone-500 hover:text-stone-900 disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeFeature(idx)}
                              title="Delete feature"
                              className="p-1 rounded text-rose-500 hover:text-rose-700"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    !isAddingFeature && (
                      <div className="p-4 rounded-lg bg-white border border-stone-200 text-center text-xs font-mono text-stone-500">
                        No features added yet. Add performers, speakers, or sponsors to highlight them on the event page.
                      </div>
                    )
                  )}
                </div>

                <div className="pt-2">
                  <div className="text-xs font-mono uppercase tracking-wider text-stone-500 font-bold mb-3">
                    Public Discovery Card Preview
                  </div>
                  <div className="max-w-sm mx-auto">
                    <div className="rounded-xl overflow-hidden border border-stone-200 bg-white text-stone-900 shadow-md p-3.5 space-y-3">
                      <EventCoverImage
                        src={coverImageUrl}
                        alt="Cover"
                        mode="poster"
                        containerClassName="rounded-lg border border-stone-200/60"
                      >
                        <div className="absolute top-2.5 right-2.5 z-10 px-2 py-0.5 rounded bg-black/80 text-white font-mono text-[10px] font-bold uppercase">
                          {category}
                        </div>
                        {currentStatus === 'PRE_LAUNCH' && (
                          <div className="absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded bg-indigo-600 text-white font-mono text-[10px] font-bold uppercase">
                            Pre-launch
                          </div>
                        )}
                        {isRecurring && (
                          <div className="absolute bottom-2.5 left-2.5 z-10 px-2 py-0.5 rounded bg-blue-900/90 text-white font-mono text-[10px] font-bold uppercase flex items-center gap-1">
                            <Repeat className="w-3 h-3" />
                            <span>Series</span>
                          </div>
                        )}
                        {isPasswordProtected && (
                          <div className="absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded bg-amber-600/95 text-white font-mono text-[10px] font-bold uppercase flex items-center gap-1">
                            <Lock className="w-3 h-3" />
                            <span>Password Protected</span>
                          </div>
                        )}
                        {!showOnExplore && (
                          <div className="absolute bottom-2.5 right-2.5 z-10 px-2 py-0.5 rounded bg-stone-800/90 text-stone-300 font-mono text-[10px] font-bold uppercase">
                            Direct Link Only
                          </div>
                        )}
                      </EventCoverImage>

                      <div className="space-y-1.5">
                        <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 font-bold">
                          {new Date(startAt).toLocaleDateString('en-US', {
                            weekday: 'short',
                            month: 'short',
                            day: 'numeric',
                          }).toUpperCase()}
                        </div>
                        <h3 className="font-display font-black text-stone-900 text-base uppercase leading-snug line-clamp-1">
                          {title || 'Your Event Title'}
                        </h3>
                        <div className="text-xs text-stone-500 flex items-center justify-between pt-1">
                          <span className="truncate max-w-[150px] font-mono text-[11px]">
                            {venueName || city || country || 'United States'}
                          </span>
                          <span className="font-bold text-stone-900 font-mono text-xs">
                            {currentStatus === 'PRE_LAUNCH'
                              ? 'Coming Soon'
                              : (() => {
                                  const minDisplay = computeVisibleMinDisplayPrice(ticketTiers);
                                  if (minDisplay === null) return 'Price TBD';
                                  return minDisplay === 0 ? 'Free' : `From $${minDisplay.toFixed(2)}`;
                                })()}
                          </span>
                        </div>
                        {features.length > 0 && (
                          <div className="pt-2 border-t border-stone-100 flex flex-wrap gap-1">
                            {features.slice(0, 3).map((f) => (
                              <span key={f.name} className="px-1.5 py-0.5 rounded bg-stone-100 text-[10px] font-mono text-stone-700">
                                {f.name}
                              </span>
                            ))}
                            {features.length > 3 && (
                              <span className="text-[10px] font-mono text-stone-400 self-center">
                                +{features.length - 3} more
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {isRecurring && (
                  <div className="p-5 rounded-xl border border-stone-200 bg-[#FAF8F5] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Layers className="w-4 h-4 text-stone-700" />
                        <span className="font-display font-black text-sm uppercase text-stone-900">
                          Recurring Series Occurrences ({occurrenceSchedulePreview.length})
                        </span>
                      </div>
                      <span className="px-2.5 py-0.5 rounded text-[10px] font-mono uppercase bg-blue-100 text-blue-800 font-bold">
                        {recurrenceFrequency}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto">
                      {occurrenceSchedulePreview.map((occ) => (
                        <div
                          key={occ.index}
                          className="p-2.5 rounded-lg bg-white border border-stone-200 text-xs font-mono flex items-center justify-between"
                        >
                          <div className="flex items-center gap-2">
                            <span className="w-5 text-stone-400 font-bold">#{occ.index}</span>
                            <span className="font-semibold text-stone-800">
                              {occ.startAt.toLocaleDateString('en-US', {
                                weekday: 'short',
                                month: 'short',
                                day: 'numeric',
                              })}
                            </span>
                          </div>
                          <span className="text-stone-500 text-[10px]">
                            {occ.startAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="p-4 rounded-xl border border-stone-200 bg-stone-50 space-y-2 text-xs font-mono">
                  <div className="font-bold text-stone-900 uppercase">Pre-Flight Verification</div>
                  <div className="flex items-center gap-2 text-stone-600">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Title: <strong>{title || 'Draft'}</strong></span>
                  </div>
                  <div className="flex items-center gap-2 text-stone-600">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Venue: <strong>{venueName}, {city}</strong></span>
                  </div>
                  <div className="flex items-center gap-2 text-stone-600">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Tiers: <strong>{ticketTiers.length} configured</strong> (Total Capacity: {ticketTiers.reduce((acc, t) => acc + (Number(t.totalCapacity) || 0), 0)})</span>
                  </div>
                </div>

                <div className="pt-6 border-t border-stone-200 flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={handlePrevStep}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 font-mono text-xs font-semibold transition-colors shadow-2xs"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>Back: Tickets & Policies</span>
                  </button>

                  <div className="flex flex-wrap items-center gap-3">
                    {canSaveChanges && (
                      <button
                        type="button"
                        onClick={() => saveMutation.mutate({ publish: false })}
                        disabled={saveMutation.isPending || isAnyImageUploading || isSubmittingRef.current}
                        className="px-4 py-2.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-900 font-mono text-xs font-semibold transition-colors shadow-2xs disabled:opacity-50"
                      >
                        {saveMutation.isPending
                          ? 'Saving...'
                          : currentStatus === 'PRE_LAUNCH' || (currentStatus === 'PUBLISHED' && !canPublishOrUnpublish)
                          ? 'Save Changes'
                          : 'Save Draft'}
                      </button>
                    )}

                    {canPublishOrUnpublish && currentStatus === 'DRAFT' && (
                      <button
                        type="button"
                        data-testid="launch-pre-launch-btn"
                        onClick={handlePreLaunchClick}
                        disabled={
                          saveMutation.isPending ||
                          isCheckingStripeReadiness ||
                          isAnyImageUploading ||
                          isSubmittingRef.current
                        }
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                      >
                        <Clock className="w-4 h-4" />
                        <span>
                          {isRecurring && !isEditing
                            ? `Announce All ${occurrenceSchedulePreview.length}`
                            : 'Announce Event'}
                        </span>
                      </button>
                    )}

                    {canPublishOrUnpublish && (
                      <button
                        type="button"
                        data-testid="step4-publish-btn"
                        onClick={() => {
                          if (currentStatus === 'PUBLISHED') {
                            saveMutation.mutate({ publish: false });
                          } else {
                            void handlePublishClick();
                          }
                        }}
                        disabled={
                          saveMutation.isPending ||
                          isCheckingStripeReadiness ||
                          isPreparingOpenSales ||
                          isAnyImageUploading ||
                          isSubmittingRef.current
                        }
                        className="inline-flex items-center gap-2 px-6 py-2.5 rounded-lg bg-stone-900 hover:bg-black text-white font-mono text-xs font-semibold uppercase tracking-wider transition-colors shadow-2xs disabled:opacity-50"
                      >
                        <Globe className="w-4 h-4" />
                        <span>
                          {isCheckingStripeReadiness
                            ? 'Checking...'
                            : isPreparingOpenSales
                            ? 'Saving...'
                            : saveMutation.isPending
                            ? 'Publishing...'
                            : isRecurring && !isEditing
                            ? `Publish All ${occurrenceSchedulePreview.length} Occurrences`
                            : currentStatus === 'PUBLISHED'
                            ? 'Update Live'
                            : currentStatus === 'PRE_LAUNCH'
                            ? 'Publish & Open Sales'
                            : 'Publish Live'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </main>
        </div>
      </div>

      {showCancelModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white rounded-xl border border-stone-200 max-w-md w-full p-6 space-y-4 shadow-xl">
            <div className="flex items-center gap-3 text-rose-600">
              <Ban className="w-6 h-6 shrink-0" />
              <h3 className="font-display font-black text-lg text-stone-900 uppercase">
                {cancelSeriesMode ? 'Cancel Recurring Series' : 'Cancel Event Occurrence'}
              </h3>
            </div>
            <p className="text-xs text-stone-600 font-sans leading-relaxed">
              {cancelSeriesMode
                ? 'Are you sure you want to cancel the entire recurring series? All future scheduled occurrences will be marked as cancelled.'
                : 'Are you sure you want to cancel this specific event occurrence? Other occurrences in this series will remain active.'}
            </p>
            <div>
              <label className="block text-xs font-mono uppercase text-stone-700 font-bold mb-1">
                Reason for Cancellation (Optional)
              </label>
              <textarea
                rows={3}
                placeholder="e.g. Severe weather conditions, venue scheduling change..."
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-[#FAF8F5] border border-stone-300 text-xs font-sans text-stone-900 focus:outline-none focus:border-stone-900"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCancelModal(false)}
                className="px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-xs font-mono font-semibold"
              >
                Go Back
              </button>
              <button
                type="button"
                onClick={() => cancelMutation.mutate()}
                disabled={cancelMutation.isPending}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-mono font-semibold uppercase tracking-wider disabled:opacity-50"
              >
                {cancelMutation.isPending ? 'Cancelling...' : 'Confirm Cancellation'}
              </button>
            </div>
          </div>
        </div>
      )}

      <OpenTicketSalesModal
        isOpen={Boolean(openSalesModalEvent)}
        onClose={() => setOpenSalesModalEvent(null)}
        event={openSalesModalEvent}
        onPublished={({ event: publishedEv, publishedMessage, notifyMessage, notifyErrorMessage }) => {
          setCurrentStatus('PUBLISHED');
          setHasUnsavedChanges(false);
          hydratedEventKeyRef.current = null;
          if (publishedEv?.ticketTiers) {
            const tierTz = publishedEv.timezone || timezone || DEFAULT_US_TIMEZONE;
            setTicketTiers(
              publishedEv.ticketTiers.map((tier) =>
                mapExistingTicketTierToForm(tier, tierTz, toInputValueInTimezone)
              )
            );
          }
          if (notifyErrorMessage) {
            showNotification('error', notifyErrorMessage);
          } else {
            showNotification('success', notifyMessage || publishedMessage);
          }
        }}
        onStripeOnboardingRequired={() => {
          setStripeGateError(null);
          setStripeGateNotice(null);
          setShowStripeGateModal(true);
          void loadSupportedCountriesIfNeeded();
          void api.finance
            .getStatus()
            .then((status) => {
              setStripeAccountStatus(status);
              if (status.country) {
                setStripeSelectedCountry(status.country);
              }
            })
            .catch(() => {});
        }}
      />

      <StripeOnboardingGateModal
        isOpen={showStripeGateModal}
        onClose={() => {
          if (!isStartingStripeSetup && !saveMutation.isPending) {
            setShowStripeGateModal(false);
            setStripeGateError(null);
          }
        }}
        accountStatus={stripeAccountStatus}
        supportedCountries={stripeSupportedCountries}
        selectedCountry={stripeSelectedCountry}
        onCountryChange={setStripeSelectedCountry}
        onCompleteSetup={handleCompleteStripeSetup}
        onSaveDraft={handleModalSaveAsDraft}
        isStartingSetup={isStartingStripeSetup}
        isSavingDraft={saveMutation.isPending}
        errorMessage={stripeGateError}
        statusNotice={stripeGateNotice}
      />

      <ImageCropModal
        isOpen={coverCropModalOpen}
        file={selectedCoverRawFile}
        mode="cover"
        title="Crop Event Cover Flyer"
        onCancel={handleCancelCoverCrop}
        onConfirm={handleConfirmCoverCrop}
      />

      <ImageCropModal
        isOpen={galleryCropModalOpen}
        file={selectedGalleryRawFile}
        mode="gallery"
        title="Crop Gallery Image"
        onCancel={handleCancelGalleryCrop}
        onConfirm={handleConfirmGalleryCrop}
      />
    </div>
  );
};
