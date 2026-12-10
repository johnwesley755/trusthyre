import { Context } from 'hono';
import prisma from '../config/prisma';
import { ApiResponse } from '../utils/ApiResponse';
import { sanitizeHtmlDescription } from '../utils/textSanitizer';

export const searchJobs = async (c: Context) => {
  try {
    const { 
      query, 
      category, 
      industry, 
      location, 
      city, 
      jobType, 
      minSalary, 
      maxSalary, 
      minExperience, 
      maxExperience, 
      sortBy, 
      employerId, 
      includeExpired, 
      source,
      nearTransit,
      transportProvided,
      page: pageParam,
      limit: limitParam
    } = c.req.query();

    const page = Math.max(1, parseInt(pageParam || '1', 10) || 1);
    const limit = Math.min(60, Math.max(1, parseInt(limitParam || '15', 10) || 15));
    const skip = (page - 1) * limit;

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    let whereClause: any = {
      AND: []
    };

    const authUser = c.get('user');
    const isAdmin = authUser?.role === 'ADMIN' || authUser?.role === 'SUPER_ADMIN';

    // External scraped jobs require approval from Admin / Super Admin before candidate visibility
    if (!isAdmin) {
      if (includeExpired === 'true') {
        whereClause.status = { in: ['OPEN', 'EXPIRED', 'CLOSED'] };
      } else {
        whereClause.status = 'OPEN';
        whereClause.AND.push({
          OR: [
            { expires_at: { gt: new Date() } },
            { expires_at: null, created_at: { gt: thirtyDaysAgo } }
          ]
        });
      }
      whereClause.NOT = [
        { is_external: true, status: { not: 'OPEN' } },
        { status: { in: ['PENDING_REVIEW', 'REJECTED'] } }
      ];
    } else {
      if (includeExpired !== 'true') {
        whereClause.status = 'OPEN';
        whereClause.AND.push({
          OR: [
            { expires_at: { gt: new Date() } },
            { expires_at: null, created_at: { gt: thirtyDaysAgo } }
          ]
        });
      }
    }

    if (query) {
      whereClause.AND.push({
        OR: [
          { title: { contains: query as string, mode: 'insensitive' } },
          { description: { contains: query as string, mode: 'insensitive' } },
          { industry: { contains: query as string, mode: 'insensitive' } },
          { employer_name: { contains: query as string, mode: 'insensitive' } },
        ]
      });
    }

    const tradeFilter = (category || industry) as string;
    if (tradeFilter && tradeFilter !== 'All') {
      whereClause.industry = { contains: tradeFilter, mode: 'insensitive' };
    }

    if (location) whereClause.location = { contains: location as string, mode: 'insensitive' };
    if (city) whereClause.city = { contains: city as string, mode: 'insensitive' };
    if (employerId) whereClause.employer_id = employerId;

    if (transportProvided === 'true') {
      whereClause.company_transport_provided = true;
    }

    if (nearTransit === 'true') {
      whereClause.AND.push({
        OR: [
          { company_transport_provided: true },
          { nearest_metro_station: { not: null } },
          { nearest_bus_stand: { not: null } },
          { landmark: { contains: 'metro', mode: 'insensitive' } },
          { landmark: { contains: 'bus', mode: 'insensitive' } },
          { landmark: { contains: 'station', mode: 'insensitive' } },
        ]
      });
    }

    if (source === 'internal') {
      whereClause.is_external = false;
    } else if (source === 'external') {
      whereClause.is_external = true;
    }

    if (minSalary || maxSalary) {
      const budgetFilter: any = {};
      if (minSalary) budgetFilter.gte = Number(minSalary);
      if (maxSalary) budgetFilter.lte = Number(maxSalary);
      whereClause.budget = budgetFilter;
    }

    if (minExperience || maxExperience) {
      const expFilter: any = {};
      if (minExperience) expFilter.gte = Number(minExperience);
      if (maxExperience) expFilter.lte = Number(maxExperience);
      whereClause.experience_years_required = expFilter;
    }

    // Determine order by
    let orderBy: any = { created_at: 'desc' };
    if (sortBy === 'salary_desc') {
      orderBy = { budget: 'desc' };
    } else if (sortBy === 'salary_asc') {
      orderBy = { budget: 'asc' };
    } else if (sortBy === 'exp_asc') {
      orderBy = { experience_years_required: 'asc' };
    }

    const [jobs, totalCount] = await Promise.all([
      prisma.jobs.findMany({ 
        where: whereClause,
        orderBy,
        skip,
        take: limit
      }),
      prisma.jobs.count({ where: whereClause })
    ]);

    const jobIds = jobs.map(j => j.id);
    const isValidUuid = (val: any): boolean =>
      typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

    const employerIds = jobs.map(j => j.employer_id).filter(Boolean);
    const validEmployerIds = employerIds.filter(isValidUuid) as string[];

    const [searchIndices, employerProfiles] = await Promise.all([
      prisma.job_search_index.findMany({ where: { job_id: { in: jobIds } } }),
      validEmployerIds.length > 0
        ? prisma.employer_profiles.findMany({
            where: {
              OR: [
                { id: { in: validEmployerIds } },
                { user_id: { in: validEmployerIds } }
              ]
            }
          })
        : Promise.resolve([])
    ]);

    const indexByJobId = new Map(searchIndices.map(si => [si.job_id, si]));
    const employerById = new Map();
    employerProfiles.forEach(ep => {
      employerById.set(ep.id, ep);
      if (ep.user_id) employerById.set(ep.user_id, ep);
    });

    const formatted = jobs.map(j => {
      const sIndex = indexByJobId.get(j.id);
      const emp = employerById.get(j.employer_id);

      // Determine clean Job Type from title or category if not explicitly set
      const defaultJobType = j.title?.toLowerCase().includes('intern') 
        ? 'Internship' 
        : (j.title?.toLowerCase().includes('contract') || j.industry?.toLowerCase().includes('contract') 
            ? 'Contract' 
            : 'Full Time');

        const effectiveExpiry = j.expires_at 
          ? new Date(j.expires_at) 
          : (j.created_at ? new Date(new Date(j.created_at).getTime() + 30 * 24 * 60 * 60 * 1000) : null);
        const isJobExpired = Boolean(
          j.status === 'EXPIRED' ||
          j.status === 'CLOSED' ||
          (effectiveExpiry && effectiveExpiry.getTime() <= Date.now())
        );

        const additionalDetails = (j.alternate_sources && typeof j.alternate_sources === 'object')
          ? ((j.alternate_sources as any).additional_details || j.alternate_sources)
          : {};

        const perks = Array.isArray(additionalDetails.perks)
          ? additionalDetails.perks
          : (Array.isArray((j as any).perks) ? (j as any).perks : []);

        const allowDirectCall = additionalDetails.allowDirectCall !== undefined 
          ? Boolean(additionalDetails.allowDirectCall) 
          : true;

        const allowDirectWhatsapp = additionalDetails.allowDirectWhatsapp !== undefined
          ? Boolean(additionalDetails.allowDirectWhatsapp)
          : true;

        const contactPhone = additionalDetails.contactPhone || additionalDetails.contact_phone || (j as any).contact_phone || null;
        const contactWhatsapp = additionalDetails.contactWhatsapp || additionalDetails.contact_whatsapp || (j as any).contact_whatsapp || null;
        const isUrgentSpotHire = Boolean(additionalDetails.isUrgentSpotHire || additionalDetails.is_urgent_spot_hire);

        const nearestMetroStation = (j as any).nearest_metro_station || additionalDetails.nearestMetroStation || additionalDetails.nearest_metro_station || null;
        const nearestBusStand = (j as any).nearest_bus_stand || additionalDetails.nearestBusStand || additionalDetails.nearest_bus_stand || null;
        const companyTransportProvided = (j as any).company_transport_provided !== undefined && (j as any).company_transport_provided !== null
          ? Boolean((j as any).company_transport_provided)
          : Boolean(additionalDetails.companyTransportProvided || additionalDetails.company_transport_provided);
        const walkingMinutesToTransit = (j as any).walking_minutes_to_transit != null
          ? Number((j as any).walking_minutes_to_transit)
          : (additionalDetails.walkingMinutesToTransit != null ? Number(additionalDetails.walkingMinutesToTransit) : 5);
        const landmark = (j as any).landmark || additionalDetails.landmark || null;

        return {
          id: j.id,
          title: j.title,
          description: sanitizeHtmlDescription(j.description),
          industry: j.industry || 'General',
          jobType: defaultJobType,
          location: j.location || '',
          city: j.city || '',
          budget: j.budget ? Number(j.budget) : 0,
          experienceYearsRequired: (() => {
            const extraExp = additionalDetails.experience != null && String(additionalDetails.experience).trim() !== ''
              ? parseInt(String(additionalDetails.experience), 10)
              : NaN;
            if (!isNaN(extraExp)) return extraExp;
            if (additionalDetails.experienceYearsRequired != null) return Number(additionalDetails.experienceYearsRequired);
            return j.experience_years_required != null ? Number(j.experience_years_required) : 0;
          })(),
          experienceLevel: 'Standard',
          status: isJobExpired ? 'EXPIRED' : (j.status || 'OPEN'),
          expiresAt: (j.expires_at || effectiveExpiry)?.toISOString(),
          isExpired: isJobExpired,
          isExternal: Boolean(j.is_external),
          sourceName: j.source_name || (j.is_external ? 'Verified Partner' : 'TrustHyre Direct'),
          sourceUrl: j.source_url || null,
          alternateSources: Array.isArray(j.alternate_sources) ? j.alternate_sources : [],
          additionalDetails,
          additional_details: additionalDetails,
          perks,
          nearestMetroStation,
          nearest_metro_station: nearestMetroStation,
          nearestBusStand,
          nearest_bus_stand: nearestBusStand,
          companyTransportProvided,
          company_transport_provided: companyTransportProvided,
          walkingMinutesToTransit,
          walking_minutes_to_transit: walkingMinutesToTransit,
          landmark,
          allowDirectCall,
          allow_direct_call: allowDirectCall,
          allowDirectWhatsapp,
          allow_direct_whatsapp: allowDirectWhatsapp,
          contactPhone,
          contact_phone: contactPhone,
          contactWhatsapp,
          contact_whatsapp: contactWhatsapp,
          isUrgentSpotHire,
          is_urgent_spot_hire: isUrgentSpotHire,
          datePosted: j.date_posted || j.created_at,
          createdAt: j.created_at,
          updatedAt: j.updated_at,
          coverImageUrl: j.cover_image_url || null,
          cover_image_url: j.cover_image_url || null,
        requiredSkills: sIndex?.required_skills
          ? sIndex.required_skills.split(',').map((s: string) => s.trim()).filter(Boolean)
          : [],
        employerProfile: emp ? {
          id: emp.id,
          companyName: emp.company_name || j.employer_name || 'Employer',
          businessTier: emp.business_tier || 'STARTER',
          isVerified: emp.is_verified || false,
          city: emp.city || j.city || '',
          logoUrl: ''
        } : (j.is_external ? {
          id: 'EXTERNAL',
          companyName: j.employer_name || 'Verified Employer',
          businessTier: 'VERIFIED_PARTNER',
          isVerified: true,
          city: j.city || '',
          logoUrl: ''
        } : null)
      };
    });

    const totalPages = Math.ceil(totalCount / limit);

    // Support both client expectations:
    // If client query specifically requests pagination or standard format, provide structured pagination
    const isPaginatedRequest = pageParam !== undefined || limitParam !== undefined;
    if (isPaginatedRequest) {
      return c.json(ApiResponse.ok({
        items: formatted,
        total: totalCount,
        page,
        limit,
        totalPages
      }));
    }

    // Default: return array directly with pagination headers for transparent compatibility
    c.header('X-Total-Count', String(totalCount));
    c.header('X-Total-Pages', String(totalPages));
    c.header('X-Current-Page', String(page));
    return c.json(ApiResponse.ok(formatted));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const getPopularEmployers = async (c: Context) => {
  try {
    const { city } = c.req.query();
    
    // Fetch employers with their active jobs count
    const employers = await prisma.employer_profiles.findMany({
      where: city ? { city: { contains: city as string, mode: 'insensitive' } } : {},
      take: 10,
      orderBy: { created_at: 'desc' }
    });

    const userIds = employers.map(e => e.user_id).filter(Boolean);
    const employerProfileIds = employers.map(e => e.id);

    const activeJobs = await prisma.jobs.findMany({
      where: {
        status: 'OPEN',
        OR: [
          { employer_id: { in: userIds } },
          { employer_id: { in: employerProfileIds } }
        ]
      },
      select: { employer_id: true }
    });

    const jobCountMap = new Map<string, number>();
    activeJobs.forEach(j => {
      const current = jobCountMap.get(j.employer_id) || 0;
      jobCountMap.set(j.employer_id, current + 1);
    });

    const popular = employers.map(emp => {
      const count = (jobCountMap.get(emp.id) || 0) + (jobCountMap.get(emp.user_id) || 0);
      return {
        id: emp.id,
        userId: emp.user_id,
        companyName: emp.company_name || 'Verified Employer',
        industry: emp.industry || 'General',
        city: emp.city || '',
        businessTier: emp.business_tier || 'STARTER',
        isVerified: emp.is_verified || false,
        activeJobsCount: count > 0 ? count : 1 // at least 1 for display or real count
      };
    });

    return c.json(ApiResponse.ok(popular));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const searchWorkers = async (c: Context) => {
  try {
    const employerId = c.get('user')?.sub;
    const { 
      query, 
      level, 
      location, 
      city, 
      skills, 
      trade, 
      minExperience, 
      maxExperience, 
      experience,
      page: pageParam,
      limit: limitParam
    } = c.req.query();

    const page = Math.max(1, parseInt(pageParam || '1', 10) || 1);
    const limit = Math.min(60, Math.max(1, parseInt(limitParam || '15', 10) || 15));
    const skip = (page - 1) * limit;

    let whereClause: any = {};

    if (query) {
      whereClause.OR = [
        { full_name: { contains: query as string, mode: 'insensitive' } },
        { skills: { contains: query as string, mode: 'insensitive' } },
        { bio: { contains: query as string, mode: 'insensitive' } },
      ];
    }

    if (location) whereClause.location = { contains: location as string, mode: 'insensitive' };
    if (city) whereClause.city = { contains: city as string, mode: 'insensitive' };
    
    const skillOrTrade = (trade || skills) as string;
    if (skillOrTrade && skillOrTrade !== 'All') {
      whereClause.skills = { contains: skillOrTrade, mode: 'insensitive' };
    }

    // Handle experience ranges
    let minExp = minExperience ? Number(minExperience) : undefined;
    let maxExp = maxExperience ? Number(maxExperience) : undefined;

    if (experience && experience !== 'all') {
      if (experience === '0-1') { minExp = 0; maxExp = 1; }
      else if (experience === '1-3') { minExp = 1; maxExp = 3; }
      else if (experience === '3-5') { minExp = 3; maxExp = 5; }
      else if (experience === '5+') { minExp = 5; maxExp = 50; }
    }

    if (minExp !== undefined || maxExp !== undefined) {
      const expFilter: any = {};
      if (minExp !== undefined) expFilter.gte = minExp;
      if (maxExp !== undefined) expFilter.lte = maxExp;
      whereClause.experience_years = expFilter;
    }

    // 1. Proactively query and exclude all Admin and Super Admin accounts at query level
    const adminUsers = await prisma.user_metadata.findMany({
      where: {
        OR: [
          { role: { in: ['ADMIN', 'SUPER_ADMIN', 'admin', 'super_admin'] } },
          { email: { contains: 'admin', mode: 'insensitive' } }
        ]
      },
      select: { id: true, email: true }
    });
    const adminUserIds = adminUsers.map(u => u.id).filter(Boolean);

    // Apply strict exclusion to database whereClause
    if (adminUserIds.length > 0) {
      whereClause.user_id = { notIn: adminUserIds };
    }
    // Also forbid profiles with Admin names
    whereClause.full_name = {
      notIn: ['Super Admin', 'Admin', 'super admin', 'admin']
    };

    const [workers, totalWorkerCount] = await Promise.all([
      prisma.worker_profiles.findMany({ 
        where: whereClause,
        orderBy: { updated_at: 'desc' },
        skip,
        take: limit
      }),
      prisma.worker_profiles.count({ where: whereClause })
    ]);

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const userIds = workers
      .map(w => w.user_id)
      .filter((id): id is string => Boolean(id) && UUID_REGEX.test(id));

    const [userMetaList, verifications] = await Promise.all([
      prisma.user_metadata.findMany({
        where: { 
          id: { in: userIds },
          role: { notIn: ['ADMIN', 'SUPER_ADMIN', 'admin', 'super_admin'] }
        },
        select: {
          id: true,
          email: true,
          first_name: true,
          last_name: true,
          profile_image_url: true,
          phone_number: true,
          email_verified: true,
          role: true
        }
      }),
      prisma.verification_records.findMany({
        where: { user_id: { in: userIds } }
      })
    ]);

    // Build lookup set of valid non-admin user IDs
    const adminSet = new Set(adminUserIds);
    const validNonAdminMeta = userMetaList.filter(u => {
      const r = (u.role || '').toUpperCase();
      const isAdm = r === 'ADMIN' || r === 'SUPER_ADMIN' || (u.email && u.email.toLowerCase().includes('admin'));
      return !isAdm && !adminSet.has(u.id);
    });

    const userMetaById = new Map(validNonAdminMeta.map(u => [u.id, u]));
    const verificationByUser = new Map(verifications.map(v => [v.user_id, v]));

    let employerOffersMap = new Map<string, string>();
    let savedWorkerIds = new Set<string>();

    if (employerId) {
      const employerProfile = await prisma.employer_profiles.findFirst({
        where: { user_id: employerId }
      });
      const employerOwnerIds = [employerId, employerProfile?.id].filter(Boolean) as string[];

      const [employerJobs, savedRecords] = await Promise.all([
        prisma.jobs.findMany({
          where: {
            OR: [
              { employer_id: employerId },
              ...(employerProfile ? [{ employer_id: employerProfile.id }] : [])
            ]
          },
          select: { id: true }
        }),
        (prisma as any).saved_workers.findMany({
          where: { employer_id: { in: employerOwnerIds } },
          select: { worker_id: true }
        })
      ]);

      savedRecords.forEach((s: any) => {
        if (s.worker_id) savedWorkerIds.add(s.worker_id);
      });

      const jobIds = employerJobs.map(j => j.id);
      if (jobIds.length > 0) {
        const offers = await prisma.job_applications.findMany({
          where: { 
            job_id: { in: jobIds }
          },
          select: { worker_id: true, status: true }
        });
        offers.forEach(o => {
          if (o.worker_id && o.status) {
            employerOffersMap.set(o.worker_id, o.status);
          }
        });
      }
    }

    const formatted = workers
      .filter(w => {
        if (!w.user_id || adminSet.has(w.user_id)) return false;
        if (!userMetaById.has(w.user_id)) return false;
        const name = (w.full_name || '').toLowerCase();
        if (name.includes('admin') || name === 'super admin') return false;
        return true;
      })
      .map(w => {
        const meta = userMetaById.get(w.user_id);
      const vRecord = verificationByUser.get(w.user_id);
      const isVerified = vRecord?.status === 'VERIFIED' || vRecord?.status === 'APPROVED' || Boolean(meta?.email_verified);
      const offerStatus = employerOffersMap.get(w.id) || (w.user_id ? employerOffersMap.get(w.user_id) : null) || null;
      const isSaved = savedWorkerIds.has(w.id) || (w.user_id ? savedWorkerIds.has(w.user_id) : false);
      const resolvedImage = (w as any).profile_image_url || meta?.profile_image_url || (w as any).profilePhoto || '';

      return {
        id: w.id,
        userId: w.user_id,
        name: w.full_name || `${meta?.first_name || ''} ${meta?.last_name || ''}`.trim() || 'Worker',
        bio: w.bio || '',
        skills: w.skills || '',
        location: w.location || '',
        city: w.city || '',
        level: w.level && !w.level.startsWith('L') ? w.level : 'Verified Specialist',
        levelNumber: w.level_number || 1,
        experienceYears: w.experience_years || 0,
        hourlyRate: w.hourly_rate ? Number(w.hourly_rate) : null,
        isVerified,
        profileImageUrl: resolvedImage,
        profilePhoto: resolvedImage,
        profile_image_url: resolvedImage,
        status: w.is_available ? 'AVAILABLE' : 'OFFLINE',
        trustScore: w.trust_score || 70,
        offerStatus,
        isOfferSent: Boolean(offerStatus),
        isSaved: Boolean(isSaved)
      };
    });

    const totalPages = Math.ceil(totalWorkerCount / limit);
    const isPaginatedRequest = pageParam !== undefined || limitParam !== undefined;

    if (isPaginatedRequest) {
      return c.json(ApiResponse.ok({
        items: formatted,
        total: totalWorkerCount,
        page,
        limit,
        totalPages
      }));
    }

    c.header('X-Total-Count', String(totalWorkerCount));
    c.header('X-Total-Pages', String(totalPages));
    c.header('X-Current-Page', String(page));
    return c.json(ApiResponse.ok(formatted));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const indexJob = async (c: Context) => {
  try {
    const data = (await c.req.json());
    await prisma.job_search_index.upsert({
      where: { job_id: data.jobId || data.job_id },
      update: { ...data, indexed_at: new Date() },
      create: { ...data, indexed_at: new Date() }
    });
    return c.json(ApiResponse.ok("Job indexed"));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const removeJob = async (c: Context) => {
  try {
    const jobId = c.req.param('jobId') as string;
    await prisma.job_search_index.delete({ where: { job_id: jobId } });
    return c.json(ApiResponse.ok("Job removed from index"));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const indexWorker = async (c: Context) => {
  try {
    const data = (await c.req.json());
    await prisma.worker_search_index.upsert({
      where: { user_id: data.userId || data.user_id },
      update: { ...data, indexed_at: new Date() },
      create: { ...data, indexed_at: new Date() }
    });
    return c.json(ApiResponse.ok("Worker indexed"));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

export const removeWorker = async (c: Context) => {
  try {
    const userId = c.req.param('userId') as string;
    await prisma.worker_search_index.delete({ where: { user_id: userId } });
    return c.json(ApiResponse.ok("Worker removed from index"));
  } catch (err: any) {
    return c.json(ApiResponse.error(err.message), 500 as any);
  }
};

