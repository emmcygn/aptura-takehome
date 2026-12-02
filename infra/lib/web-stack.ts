import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import { isProd, type InfraConfig } from './config.js';
import type { DataStack } from './data-stack.js';
import { ORIGIN_VERIFY_HEADER } from './services-stack.js';

export interface WebStackProps extends StackProps {
  config: InfraConfig;
  data: DataStack;
}

// Use the same routing rules for both apps. Validate segments without changing
// the URI that CloudFront forwards when a request bypasses the SPA shell.
const SPA_REWRITE = String.raw`function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if ((request.method !== 'GET' && request.method !== 'HEAD') || !uri.startsWith('/') ||
      uri.startsWith('/assets/') || uri.startsWith('/api/') || uri.startsWith('/brand/') ||
      uri === '/index.html' || uri === '/favicon.ico' || uri === '/robots.txt') {
    return request;
  }

  var segments = uri.replace(/\/$/, '').split('/').slice(1);
  for (var i = 0; i < segments.length; i++) {
    var raw = segments[i];
    if (!raw || /[?#]/.test(raw)) return request;
    var decoded;
    try {
      decoded = decodeURIComponent(raw);
    } catch (error) {
      return request;
    }

    // Require valid first-pass encoding, then allow literal percent signs while rejecting unsafe segments or nesting beyond eight residual ASCII decoding passes.
    for (var depth = 0; depth <= 8; depth++) {
      if (decoded === '.' || decoded === '..' || /[\\\/\x00-\x1f\x7f-\x9f]|%c2%[89][0-9a-f]/i.test(decoded)) {
        return request;
      }
      var next = decoded.replace(/%([0-7][0-9a-f])/gi, function (_, byte) {
        return String.fromCharCode(parseInt(byte, 16));
      });
      if (next === decoded) break;
      if (depth === 8) return request;
      decoded = next;
    }
  }

  request.uri = '/index.html';
  return request;
}`;

/** Tells the API which distribution a request came through (`expert` or `ops`). */
export const EDGE_HEADER = 'X-Aptura-Edge';

/** Both static front-ends on CloudFront, each also fronting the API at /api/*. */
export class WebStack extends Stack {
  readonly expertBucket: s3.Bucket;
  readonly opsBucket: s3.Bucket;
  readonly expertDistribution: cloudfront.Distribution;
  readonly opsDistribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { config, data } = props;
    const prod = isProd(config);

    const certificate = acm.Certificate.fromCertificateArn(
      this,
      'CloudFrontCertificate',
      config.cloudfrontCertificateArn,
    );
    const assetCache = new cloudfront.CachePolicy(this, 'AssetCache', {
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.seconds(0),
      maxTtl: Duration.days(365),
      enableAcceptEncodingBrotli: true,
      enableAcceptEncodingGzip: true,
    });

    const bucket = (name: string): s3.Bucket =>
      new s3.Bucket(this, name, {
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        versioned: true,
        lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30) }],
        removalPolicy: prod ? RemovalPolicy.RETAIN : RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      });

    // Same-origin API: the browser calls /api/* on its own domain, so session
    // cookies are first-party and no CORS is needed between app and API.
    const apiOrigin = (edge: 'expert' | 'ops'): origins.HttpOrigin =>
      new origins.HttpOrigin(config.apiDomain, {
        protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
        customHeaders: {
          [ORIGIN_VERIFY_HEADER]: data.originVerifySecret.secretValue.unsafeUnwrap(),
          // Origin custom headers overwrite anything the viewer sends, so the API
          // can trust this to learn which distribution a request came through.
          // The API must require `x-aptura-edge: ops` for ops-only procedures:
          // the ops WAF allow-list only protects requests arriving via the ops
          // domain, and /api/* is also reachable through the expert domain.
          [EDGE_HEADER]: edge,
        },
        readTimeout: Duration.seconds(60),
      });

    const distribution = (
      name: string,
      siteBucket: s3.Bucket,
      domain: string,
      edge: 'expert' | 'ops',
      webAclArn: string,
    ): cloudfront.Distribution => {
      const siteOrigin = origins.S3BucketOrigin.withOriginAccessControl(siteBucket);
      const rewrite = new cloudfront.Function(this, `${name}SpaRewrite`, {
        code: cloudfront.FunctionCode.fromInline(SPA_REWRITE),
        runtime: cloudfront.FunctionRuntime.JS_2_0,
      });
      return new cloudfront.Distribution(this, name, {
        comment: `aptura-${config.stage} ${name}`,
        domainNames: [domain],
        certificate,
        minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        defaultRootObject: 'index.html',
        priceClass: prod
          ? cloudfront.PriceClass.PRICE_CLASS_ALL
          : cloudfront.PriceClass.PRICE_CLASS_100,
        webAclId: webAclArn,
        defaultBehavior: {
          origin: siteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
          compress: true,
          functionAssociations: [
            { function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
          ],
        },
        additionalBehaviors: {
          '/api/*': {
            origin: apiOrigin(edge),
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            // Forwards cookies, query strings and headers; the Host header stays
            // the origin's own name so the ALB certificate matches.
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
            responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
          },
          '/assets/*': {
            origin: siteOrigin,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            cachePolicy: assetCache,
            responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
            compress: true,
          },
        },
      });
    };

    // ---- Expert: public, so no allow-list. Per-IP rate limit blocks; the AWS common
    // rule set only counts for now (its body-size rules can reject legitimate API
    // payloads, so review the counts before switching it to block).
    const publicRules = (site: 'expert' | 'ops'): wafv2.CfnWebACL.RuleProperty[] => [
      {
        name: 'rate-limit-per-ip',
        priority: 0,
        action: { block: {} },
        statement: { rateBasedStatement: { limit: 2000, aggregateKeyType: 'IP' } },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `aptura-${config.stage}-${site}-rate`,
          sampledRequestsEnabled: false,
        },
      },
      {
        name: 'aws-common-rule-set',
        priority: 1,
        overrideAction: { count: {} },
        statement: {
          managedRuleGroupStatement: { vendorName: 'AWS', name: 'AWSManagedRulesCommonRuleSet' },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          metricName: `aptura-${config.stage}-${site}-common`,
          sampledRequestsEnabled: false,
        },
      },
    ];

    // ---- Ops: IP allow-list. Default action is block, so an empty list means nobody gets in.
    // `opsAccess=open` (demo only, refused in prod) lets every address in, behind the
    // same rate limit and managed rules as the expert site; sign-in is then the gate.
    // The IP set stays either way, so switching back is one context value.
    const allowedIps = new wafv2.CfnIPSet(this, 'OpsAllowedIps', {
      name: `aptura-${config.stage}-ops-allowed-ips`,
      scope: 'CLOUDFRONT',
      ipAddressVersion: 'IPV4',
      addresses: config.opsAllowedCidrs,
    });
    const opsOpen = config.opsAccess === 'open';
    const opsAcl = new wafv2.CfnWebACL(this, 'OpsWebAcl', {
      name: `aptura-${config.stage}-ops`,
      scope: 'CLOUDFRONT',
      defaultAction: opsOpen ? { allow: {} } : { block: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `aptura-${config.stage}-ops`,
        sampledRequestsEnabled: false,
      },
      rules: opsOpen
        ? publicRules('ops')
        : [
            {
              name: 'allow-listed-ips',
              priority: 0,
              action: { allow: {} },
              statement: { ipSetReferenceStatement: { arn: allowedIps.attrArn } },
              visibilityConfig: {
                cloudWatchMetricsEnabled: true,
                metricName: `aptura-${config.stage}-ops-allowed`,
                sampledRequestsEnabled: false,
              },
            },
          ],
    });

    const expertAcl = new wafv2.CfnWebACL(this, 'ExpertWebAcl', {
      name: `aptura-${config.stage}-expert`,
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `aptura-${config.stage}-expert`,
        sampledRequestsEnabled: false,
      },
      rules: publicRules('expert'),
    });

    this.expertBucket = bucket('ExpertSiteBucket');
    this.opsBucket = bucket('OpsSiteBucket');
    this.expertDistribution = distribution(
      'Expert',
      this.expertBucket,
      config.expertDomain,
      'expert',
      expertAcl.attrArn,
    );
    this.opsDistribution = distribution(
      'Ops',
      this.opsBucket,
      config.opsDomain,
      'ops',
      opsAcl.attrArn,
    );

    for (const [label, bucketName, dist, domain] of [
      ['Expert', this.expertBucket.bucketName, this.expertDistribution, config.expertDomain],
      ['Ops', this.opsBucket.bucketName, this.opsDistribution, config.opsDomain],
    ] as const) {
      new CfnOutput(this, `${label}BucketName`, { value: bucketName });
      new CfnOutput(this, `${label}DistributionId`, { value: dist.distributionId });
      new CfnOutput(this, `${label}DistributionDomain`, {
        value: dist.distributionDomainName,
        description: `Point a CNAME/alias for ${domain} here`,
      });
    }
  }
}
