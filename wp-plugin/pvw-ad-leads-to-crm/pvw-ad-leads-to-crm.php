<?php
/**
 * Plugin Name:       PVW Ad Leads to CRM
 * Description:       Copies every lead from the ad landing page forms into the Precision Vehicle Wraps CRM. The landing pages, their forms and their lead emails stay exactly as they are. Tools > Ad leads to CRM lists what was sent.
 * Version:           1.0.0
 * Requires at least: 5.6
 * Requires PHP:      7.0
 * Author:            Brandon Rose
 * License:           GPL-2.0-or-later
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

// The CRM's inbound webhook: the same one the site's own quote form posts to.
define( 'PVW_ALC_WEBHOOK', 'https://services.leadconnectorhq.com/hooks/hrVgZySsdb9y1vpJfUw7/webhook-trigger/USkvJQNA7osuZzOhja9b' );
define( 'PVW_ALC_SOURCE', 'Ad Landing Page' );
define( 'PVW_ALC_MIN_MS', 1500 ); // Same floor as the site's quote form: faster than this is a bot.
define( 'PVW_ALC_LOG', 'pvw_alc_log' );
define( 'PVW_ALC_LOG_KEEP', 50 );
define( 'PVW_ALC_TRIES', 3 );

/*
 * The landing pages post to admin-ajax.php with action=palp_lead. Their own
 * plugin answers that request (saves the lead, emails the shop, replies JSON).
 * We run before it and only take a copy of what was posted. The CRM call
 * happens at shutdown, after the visitor already has the answer.
 */
add_action( 'init', 'pvw_alc_maybe_capture', -1000 );
add_action( 'wp_ajax_nopriv_palp_lead', 'pvw_alc_capture', -1000 );
add_action( 'wp_ajax_palp_lead', 'pvw_alc_capture', -1000 );
add_action( 'pvw_alc_retry', 'pvw_alc_retry', 10, 2 );
add_action( 'admin_menu', 'pvw_alc_admin_menu' );

// admin-ajax.php runs init and admin_init before the ajax action: start at
// init in case the landing page plugin answers early.
function pvw_alc_maybe_capture() {
	if ( wp_doing_ajax() && isset( $_REQUEST['action'] ) && 'palp_lead' === $_REQUEST['action'] ) { // phpcs:ignore WordPress.Security.NonceVerification
		pvw_alc_capture();
	}
}

function pvw_alc_capture() {
	static $armed = false;
	if ( $armed ) {
		return;
	}
	$armed = true;
	try {
		$post    = wp_unslash( $_POST );   // phpcs:ignore WordPress.Security.NonceVerification -- read only; the landing page plugin handles the request.
		$cookies = wp_unslash( $_COOKIE );
		$referer = isset( $_SERVER['HTTP_REFERER'] ) ? (string) wp_unslash( $_SERVER['HTTP_REFERER'] ) : '';
		$level   = ob_get_level();
		ob_start(); // Lets us read the landing page plugin's JSON answer at shutdown.
		add_action(
			'shutdown',
			function () use ( $post, $cookies, $referer, $level ) {
				pvw_alc_after_response( is_array( $post ) ? $post : array(), is_array( $cookies ) ? $cookies : array(), $referer, $level );
			},
			0 // Before core's wp_ob_end_flush_all (priority 1) empties the buffers.
		);
	} catch ( \Throwable $e ) {
		// Never get in the way of the landing page form.
	}
}

function pvw_alc_after_response( array $post, array $cookies, $referer, $level ) {
	// 1. Read the landing page plugin's answer, then hand it to the visitor
	// untouched and close the request, before any of our own code runs.
	$body = null;
	try {
		// A buffer opened after ours (by another plugin) is folded into ours
		// first, so we read the whole answer.
		while ( ob_get_level() > $level + 1 ) {
			if ( ! @ob_end_flush() ) { // phpcs:ignore WordPress.PHP.NoSilencedErrors
				break;
			}
		}
		if ( ob_get_level() === $level + 1 ) {
			$body = (string) ob_get_contents();
		}
		while ( ob_get_level() > $level ) {
			if ( ! @ob_end_flush() ) { // phpcs:ignore WordPress.PHP.NoSilencedErrors
				break;
			}
		}
		ignore_user_abort( true );
		if ( function_exists( 'fastcgi_finish_request' ) ) {
			fastcgi_finish_request();
		} elseif ( function_exists( 'litespeed_finish_request' ) ) {
			litespeed_finish_request();
		}
	} catch ( \Throwable $e ) {
		return;
	}

	// 2. Anything our own code prints from here on is thrown away, so it can
	// never end up in the visitor's answer.
	ob_start();
	try {
		$slug    = pvw_alc_slug( $post );
		$where   = pvw_alc_where( $post );
		$verdict = pvw_alc_verdict( $post, $body );
		if ( 'send' === $verdict ) {
			$verdict = pvw_alc_send( pvw_alc_payload( $post, $cookies, $referer ), 1 );
		}
		pvw_alc_log( $slug, $where, $verdict );
	} catch ( \Throwable $e ) {
		try {
			pvw_alc_log( '', '', 'error: ' . $e->getMessage() );
		} catch ( \Throwable $ignored ) {
			// Nothing more to do.
		}
	}
	ob_end_clean();
}

/**
 * 'send', or why not. $body is the landing page plugin's answer, or null when
 * its buffer was closed before shutdown (then we cannot see the answer and send
 * anyway, because a lost lead costs more than a duplicate).
 */
function pvw_alc_verdict( array $post, $body ) {
	if ( '' !== trim( pvw_alc_str( $post, 'palp_hp' ) ) ) {
		return 'skipped: bot (hidden field filled)';
	}
	if ( (int) pvw_alc_str( $post, 'palp_t' ) < PVW_ALC_MIN_MS ) {
		return 'skipped: bot (sent too fast)';
	}
	if ( '' === trim( pvw_alc_str( $post, 'emailaddress' ) ) && '' === trim( pvw_alc_str( $post, 'phonenumber' ) ) ) {
		return 'skipped: no email or phone';
	}
	if ( null !== $body ) {
		$json = json_decode( trim( preg_replace( '/^\xEF\xBB\xBF/', '', $body ) ), true );
		if ( ! is_array( $json ) || empty( $json['success'] ) ) {
			return 'skipped: the landing page form did not accept it';
		}
	}
	return 'send';
}

function pvw_alc_str( array $a, $key ) {
	if ( ! isset( $a[ $key ] ) ) {
		return '';
	}
	$v = $a[ $key ];
	if ( is_array( $v ) ) {
		$flat = array();
		array_walk_recursive(
			$v,
			function ( $x ) use ( &$flat ) {
				if ( is_scalar( $x ) && '' !== (string) $x ) {
					$flat[] = (string) $x;
				}
			}
		);
		return implode( ', ', $flat );
	}
	return is_scalar( $v ) ? (string) $v : '';
}

function pvw_alc_clean( $s, $max = 1000 ) {
	$s = wp_check_invalid_utf8( (string) $s, true );
	$s = trim( preg_replace( '/[ \t]+/u', ' ', str_replace( "\r", '', $s ) ) );
	return function_exists( 'mb_substr' ) ? mb_substr( $s, 0, $max ) : substr( $s, 0, $max );
}

function pvw_alc_slug( array $post ) {
	return sanitize_title( pvw_alc_str( $post, 'palp_page' ) );
}

function pvw_alc_where( array $post ) {
	return 'closing' === pvw_alc_str( $post, 'palp_form' ) ? 'closing' : 'header';
}

/** The service name staff already see on web leads. Fleet must stay exact: the CRM routes it to Alex. */
function pvw_alc_service( $slug, array $post ) {
	switch ( $slug ) {
		case 'ppf-basic-package':
		case 'ppf-full-front':
			return 'Paint Protection Film (PPF)';
		case 'business-ppf':
			return 'Business PPF (Work Vehicles)';
		case 'ceramic-coating-edmonton':
			return 'Ceramic Coating';
		case 'car-wraps-edmonton':
			return 0 === strcasecmp( trim( pvw_alc_str( $post, 'wraptype' ) ), 'Partial wrap' ) ? 'Partial Wrap' : 'Color Change Wrap';
		case 'fleet-wraps-edmonton':
			return 'Fleet Wrap (Multiple Vehicles)';
		case 'window-tinting-edmonton':
			return 'Window Tinting';
		case 'windshield-protection-edmonton':
			return 'Windshield Protection';
	}
	// A landing page added later: go by its address.
	$guess = array(
		'fleet'      => 'Fleet Wrap (Multiple Vehicles)',
		'ppf'        => 'Paint Protection Film (PPF)',
		'ceramic'    => 'Ceramic Coating',
		'tint'       => 'Window Tinting',
		'windshield' => 'Windshield Protection',
		'wrap'       => 'Color Change Wrap',
	);
	foreach ( $guess as $word => $service ) {
		if ( false !== strpos( $slug, $word ) ) {
			return $service;
		}
	}
	return 'Not Sure Yet';
}

/** Question labels as the landing pages word them. Unknown fields keep their own name. */
function pvw_alc_labels() {
	return array(
		'companyname'      => 'Company Name',
		'package'          => 'Package',
		'transport'        => 'Transport',
		'numberofvehicles' => 'Number of vehicles',
		'vehicletypes'     => 'Vehicle types',
		'coverage'         => 'Coverage',
		'coat'             => 'What to coat',
		'wraptype'         => 'Wrap type',
		'finishyoulike'    => 'Finish you like',
		'design'           => 'Design',
		'windowstotint'    => 'Windows to tint',
		'shade'            => 'Preferred shade',
		'glasstoprotect'   => 'Glass to protect',
	);
}

function pvw_alc_payload( array $post, array $cookies, $referer ) {
	$slug  = pvw_alc_slug( $post );
	$where = pvw_alc_where( $post );

	$name  = pvw_alc_clean( pvw_alc_str( $post, 'fullname' ), 200 );
	$parts = '' === $name ? array( '' ) : preg_split( '/\s+/u', $name, 2 );
	$first = $parts[0];
	$last  = isset( $parts[1] ) ? $parts[1] : '';

	$skip   = array( 'action', 'fullname', 'phonenumber', 'emailaddress', 'vehicleyearmakeand', 'shade-help' );
	$labels = pvw_alc_labels();
	$help   = '' !== trim( pvw_alc_str( $post, 'shade-help' ) );
	$lines  = array();
	foreach ( $post as $key => $unused ) {
		$key = (string) $key;
		// Form plumbing (security tokens, captcha answers) is not something staff need to read.
		if ( in_array( $key, $skip, true ) || 0 === strpos( $key, 'palp_' ) || 0 === strpos( $key, '_' ) || preg_match( '/nonce|captcha|turnstile|^security$/i', $key ) ) {
			continue;
		}
		$value = pvw_alc_clean( pvw_alc_str( $post, $key ) );
		if ( 'shade' === $key ) {
			$value = $help ? 'Help me choose' : ( is_numeric( $value ) ? $value . '%' : $value );
		}
		if ( '' === $value ) {
			continue;
		}
		$lines[] = ( isset( $labels[ $key ] ) ? $labels[ $key ] : $key ) . ': ' . $value;
	}
	if ( $help && ! isset( $post['shade'] ) ) {
		$lines[] = 'Preferred shade: Help me choose';
	}
	$lines[] = 'Landing page: ' . $slug . ' (' . ( 'closing' === $where ? 'bottom' : 'top' ) . ' form)';

	$a = pvw_alc_attribution( $cookies, $referer );
	if ( '' !== $a['utm_summary'] ) {
		$lines[] = 'Ad tracking: ' . $a['utm_summary'];
	}

	$page_url = '' !== $referer ? esc_url_raw( $referer ) : home_url( '/' . $slug . '/' );

	return array_merge(
		array(
			'firstName'                 => $first,
			'lastName'                  => $last,
			'email'                     => sanitize_email( pvw_alc_str( $post, 'emailaddress' ) ),
			'phone'                     => pvw_alc_clean( pvw_alc_str( $post, 'phonenumber' ), 40 ),
			'vehicle_year'              => '',
			'vehicle_make'              => '',
			'vehicle_model'             => pvw_alc_clean( pvw_alc_str( $post, 'vehicleyearmakeand' ), 200 ),
			'vehicle_trim'              => '',
			'service_type'              => pvw_alc_service( $slug, $post ),
			'message'                   => implode( "\n", $lines ),
			// These forms ask for no text consent, so none is claimed.
			'sms_consent_transactional' => false,
			'sms_consent_marketing'     => false,
			'consent_timestamp'         => '',
			'consent_user_agent'        => '',
			'source'                    => PVW_ALC_SOURCE,
			'page_url'                  => $page_url,
			'form_variant'              => 'landing:' . $slug . ':' . $where,
			'company_name'              => pvw_alc_clean( pvw_alc_str( $post, 'companyname' ), 200 ),
			'vehicle_count'             => pvw_alc_clean( pvw_alc_str( $post, 'numberofvehicles' ), 40 ),
		),
		$a
	);
}

/** Where the lead came from: the landing page address first, then the HandL UTM Grabber and Google Ads cookies. */
function pvw_alc_attribution( array $cookies, $referer ) {
	$q     = array();
	$query = '' !== $referer ? wp_parse_url( $referer, PHP_URL_QUERY ) : '';
	if ( $query ) {
		parse_str( $query, $q );
	}
	$a = array();
	foreach ( array( 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid' ) as $k ) {
		$v       = pvw_alc_str( $q, $k );
		$a[ $k ] = pvw_alc_clean( '' !== $v ? $v : pvw_alc_str( $cookies, $k ), 300 );
	}
	if ( '' === $a['gclid'] ) {
		$gcl = pvw_alc_str( $cookies, '_gcl_aw' );
		if ( '' !== $gcl ) {
			$a['gclid'] = pvw_alc_clean( implode( '.', array_slice( explode( '.', $gcl ), 2 ) ), 300 );
		}
	}
	$a['landing_page']      = pvw_alc_clean( pvw_alc_str( $cookies, 'handl_landing_page' ), 500 );
	$a['original_referrer'] = pvw_alc_clean( pvw_alc_str( $cookies, 'handl_original_ref' ), 500 );
	$a['referrer']          = pvw_alc_clean( pvw_alc_str( $cookies, 'handl_ref' ), 500 );

	$summary = array();
	foreach ( array( 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content' ) as $k ) {
		if ( '' !== $a[ $k ] ) {
			$summary[] = substr( $k, 4 ) . '=' . $a[ $k ];
		}
	}
	if ( '' !== $a['gclid'] ) {
		$summary[] = 'gclid';
	}
	if ( '' !== $a['fbclid'] ) {
		$summary[] = 'fbclid';
	}
	if ( '' !== $a['landing_page'] ) {
		$summary[] = 'landing=' . $a['landing_page'];
	}
	if ( '' !== $a['original_referrer'] ) {
		$summary[] = 'ref=' . $a['original_referrer'];
	}
	$a['utm_summary'] = pvw_alc_clean( implode( ' | ', $summary ), 500 );
	return $a;
}

function pvw_alc_send( array $payload, $attempt ) {
	$res = wp_remote_post(
		apply_filters( 'pvw_alc_webhook_url', PVW_ALC_WEBHOOK ),
		array(
			'timeout' => 10,
			'headers' => array( 'Content-Type' => 'application/json' ),
			'body'    => wp_json_encode( $payload ),
		)
	);
	if ( is_wp_error( $res ) ) {
		$note = 'not sent, try ' . $attempt . ': ' . $res->get_error_message();
		if ( $attempt < PVW_ALC_TRIES ) {
			wp_schedule_single_event( time() + 300 * $attempt, 'pvw_alc_retry', array( $payload, $attempt + 1 ) );
			$note .= ' (tries again in ' . ( 5 * $attempt ) . ' min)';
		}
		return $note;
	}
	// The CRM's webhook answers 422 even when it took the lead, so any answer counts as sent.
	return 'sent to the CRM' . ( $attempt > 1 ? ' on try ' . $attempt : '' ) . ' (' . wp_remote_retrieve_response_code( $res ) . ')';
}

function pvw_alc_retry( $payload, $attempt ) {
	if ( ! is_array( $payload ) ) {
		return;
	}
	$variant = explode( ':', isset( $payload['form_variant'] ) ? (string) $payload['form_variant'] : '' );
	pvw_alc_log( isset( $variant[1] ) ? $variant[1] : '', isset( $variant[2] ) ? $variant[2] : '', pvw_alc_send( $payload, (int) $attempt ) );
}

function pvw_alc_log( $slug, $where, $result ) {
	$log = get_option( PVW_ALC_LOG, array() );
	if ( ! is_array( $log ) ) {
		$log = array();
	}
	array_unshift(
		$log,
		array(
			't'      => time(),
			'page'   => (string) $slug,
			'form'   => (string) $where,
			'result' => (string) $result,
		)
	);
	update_option( PVW_ALC_LOG, array_slice( $log, 0, PVW_ALC_LOG_KEEP ), false );
}

function pvw_alc_admin_menu() {
	add_management_page( 'Ad leads to CRM', 'Ad leads to CRM', 'manage_options', 'pvw-ad-leads-to-crm', 'pvw_alc_admin_page' );
}

function pvw_alc_admin_page() {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$log = get_option( PVW_ALC_LOG, array() );
	echo '<div class="wrap"><h1>Ad leads to CRM</h1>';
	echo '<p>Every landing page form submission, newest first (last ' . (int) PVW_ALC_LOG_KEEP . '). Names and contact details are not kept here: open the CRM for those.</p>';
	if ( empty( $log ) || ! is_array( $log ) ) {
		echo '<p><em>No landing page submissions yet.</em></p></div>';
		return;
	}
	echo '<table class="widefat striped"><thead><tr><th>When</th><th>Landing page</th><th>Form</th><th>Result</th></tr></thead><tbody>';
	foreach ( $log as $row ) {
		$t    = isset( $row['t'] ) ? (int) $row['t'] : 0;
		$when = function_exists( 'wp_date' ) ? wp_date( 'M j, Y g:i a', $t ) : gmdate( 'M j, Y g:i a', $t ) . ' UTC';
		$form = isset( $row['form'] ) ? ( 'closing' === $row['form'] ? 'bottom' : ( 'header' === $row['form'] ? 'top' : '' ) ) : '';
		echo '<tr><td>' . esc_html( $when ) . '</td><td>' . esc_html( isset( $row['page'] ) ? $row['page'] : '' ) . '</td><td>' . esc_html( $form ) . '</td><td>' . esc_html( isset( $row['result'] ) ? $row['result'] : '' ) . '</td></tr>';
	}
	echo '</tbody></table></div>';
}
