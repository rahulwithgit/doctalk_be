const express = require('express');
const { body, validationResult } = require('express-validator');
const Appointment = require('../models/Appointment');
const Doctor = require('../models/Doctor');
const User = require('../models/User');
const { auth, requireRole } = require('../middleware/auth');

const router = express.Router();

// @route   GET /api/appointments
// @desc    Get appointments (filtered by user role)
// @access  Private
router.get('/', auth, async (req, res) => {
  try {
    const { status, date, page = 1, limit = 10 } = req.query;
    let query = {};

    // Filter based on user role
    if (req.user.role === 'patient') {
      query.patient = req.user._id;
    } else if (req.user.role === 'doctor') {
      // Find doctor profile for the user
      const doctor = await Doctor.findOne({ user: req.user._id });
      if (!doctor) {
        return res.status(404).json({ message: 'Doctor profile not found' });
      }
      query.doctor = doctor._id;
    }

    // Additional filters
    if (status) {
      query.status = status;
    }
    if (date) {
      const startDate = new Date(date);
      const endDate = new Date(date);
      endDate.setDate(endDate.getDate() + 1);
      query.appointmentDate = {
        $gte: startDate,
        $lt: endDate
      };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const appointments = await Appointment.find(query)
      .populate('patient', 'name email phone')
      .populate('doctor', 'specialization consultationFee')
      .populate({
        path: 'doctor',
        populate: {
          path: 'user',
          select: 'name email phone'
        }
      })
      .sort({ appointmentDate: 1, 'appointmentTime.startTime': 1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Appointment.countDocuments(query);

    res.json({
      appointments,
      pagination: {
        current: parseInt(page),
        pages: Math.ceil(total / parseInt(limit)),
        total
      }
    });
  } catch (error) {
    console.error('Get appointments error:', error);
    res.status(500).json({ message: 'Server error fetching appointments' });
  }
});

// @route   GET /api/appointments/:id
// @desc    Get appointment details
// @access  Private
router.get('/:id', auth, async (req, res) => {
  try {
    const appointment = await Appointment.findById(req.params.id)
      .populate('patient', 'name email phone dateOfBirth gender')
      .populate('doctor', 'specialization consultationFee')
      .populate({
        path: 'doctor',
        populate: {
          path: 'user',
          select: 'name email phone'
        }
      });

    if (!appointment) {
      return res.status(404).json({ message: 'Appointment not found' });
    }

    // Check if user has access to this appointment
    const hasAccess = req.user.role === 'patient' 
      ? appointment.patient._id.toString() === req.user._id.toString()
      : appointment.doctor.user._id.toString() === req.user._id.toString();

    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied' });
    }

    res.json(appointment);
  } catch (error) {
    console.error('Get appointment error:', error);
    res.status(500).json({ message: 'Server error fetching appointment' });
  }
});

// @route   POST /api/appointments
// @desc    Book a new appointment
// @access  Private (Patient only)
router.post('/', [
  auth,
  requireRole(['patient']),
  body('doctorId').isMongoId().withMessage('Valid doctor ID is required'),
  body('appointmentDate').isISO8601().withMessage('Valid appointment date is required'),
  body('appointmentTime.startTime').matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).withMessage('Valid start time is required'),
  body('appointmentTime.endTime').matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).withMessage('Valid end time is required'),
  body('reason').trim().isLength({ min: 5 }).withMessage('Reason must be at least 5 characters'),
  body('symptoms').optional().trim()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { doctorId, appointmentDate, appointmentTime, reason, symptoms, isOnline } = req.body;

    // Check if doctor exists
    const doctor = await Doctor.findById(doctorId);
    if (!doctor) {
      return res.status(404).json({ message: 'Doctor not found' });
    }

    // Check if appointment date is in the future
    const appointmentDateTime = new Date(appointmentDate);
    if (appointmentDateTime <= new Date()) {
      return res.status(400).json({ message: 'Appointment date must be in the future' });
    }

    // Check if time slot is available
    const isAvailable = await checkTimeSlotAvailability(doctorId, appointmentDate, appointmentTime);
    if (!isAvailable) {
      return res.status(400).json({ message: 'Time slot is not available' });
    }

    // Check for existing appointment at the same time
    const existingAppointment = await Appointment.findOne({
      doctor: doctorId,
      appointmentDate: appointmentDateTime,
      'appointmentTime.startTime': appointmentTime.startTime,
      status: { $in: ['scheduled', 'confirmed'] }
    });

    if (existingAppointment) {
      return res.status(400).json({ message: 'Time slot is already booked' });
    }

    // Create appointment
    const appointment = new Appointment({
      patient: req.user._id,
      doctor: doctorId,
      appointmentDate: appointmentDateTime,
      appointmentTime,
      reason,
      symptoms,
      amount: doctor.consultationFee,
      isOnline: isOnline || false
    });

    await appointment.save();

    // Populate the appointment for response
    await appointment.populate([
      { path: 'patient', select: 'name email phone' },
      { 
        path: 'doctor', 
        select: 'specialization consultationFee',
        populate: {
          path: 'user',
          select: 'name email phone'
        }
      }
    ]);

    res.status(201).json({
      message: 'Appointment booked successfully',
      appointment
    });
  } catch (error) {
    console.error('Book appointment error:', error);
    res.status(500).json({ message: 'Server error booking appointment' });
  }
});

// @route   PUT /api/appointments/:id
// @desc    Update appointment (status, notes, prescription)
// @access  Private
router.put('/:id', [
  auth,
  body('status').optional().isIn(['scheduled', 'confirmed', 'completed', 'cancelled', 'no-show']),
  body('notes').optional().trim(),
  body('prescription').optional().trim(),
  body('followUpDate').optional().isISO8601(),
  body('meetingLink').optional().isURL()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const appointment = await Appointment.findById(req.params.id);
    if (!appointment) {
      return res.status(404).json({ message: 'Appointment not found' });
    }

    // Check access permissions
    const hasAccess = req.user.role === 'patient' 
      ? appointment.patient.toString() === req.user._id.toString()
      : appointment.doctor.toString() === (await Doctor.findOne({ user: req.user._id }))?._id.toString();

    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Update fields based on user role
    const updateData = {};
    
    if (req.user.role === 'patient') {
      // Patients can only cancel appointments
      if (req.body.status === 'cancelled') {
        updateData.status = 'cancelled';
      }
    } else if (req.user.role === 'doctor') {
      // Doctors can update status, notes, prescription, etc.
      if (req.body.status) updateData.status = req.body.status;
      if (req.body.notes !== undefined) updateData.notes = req.body.notes;
      if (req.body.prescription !== undefined) updateData.prescription = req.body.prescription;
      if (req.body.followUpDate) updateData.followUpDate = req.body.followUpDate;
      if (req.body.meetingLink) updateData.meetingLink = req.body.meetingLink;
    }

    const updatedAppointment = await Appointment.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    ).populate([
      { path: 'patient', select: 'name email phone' },
      { 
        path: 'doctor', 
        select: 'specialization consultationFee',
        populate: {
          path: 'user',
          select: 'name email phone'
        }
      }
    ]);

    res.json({
      message: 'Appointment updated successfully',
      appointment: updatedAppointment
    });
  } catch (error) {
    console.error('Update appointment error:', error);
    res.status(500).json({ message: 'Server error updating appointment' });
  }
});

// @route   DELETE /api/appointments/:id
// @desc    Cancel appointment
// @access  Private
router.delete('/:id', auth, async (req, res) => {
  try {
    const appointment = await Appointment.findById(req.params.id);
    if (!appointment) {
      return res.status(404).json({ message: 'Appointment not found' });
    }

    // Check access permissions
    const hasAccess = req.user.role === 'patient' 
      ? appointment.patient.toString() === req.user._id.toString()
      : appointment.doctor.toString() === (await Doctor.findOne({ user: req.user._id }))?._id.toString();

    if (!hasAccess) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Only allow cancellation if appointment is not completed
    if (appointment.status === 'completed') {
      return res.status(400).json({ message: 'Cannot cancel completed appointment' });
    }

    appointment.status = 'cancelled';
    await appointment.save();

    res.json({ message: 'Appointment cancelled successfully' });
  } catch (error) {
    console.error('Cancel appointment error:', error);
    res.status(500).json({ message: 'Server error cancelling appointment' });
  }
});

// Helper function to check time slot availability
async function checkTimeSlotAvailability(doctorId, appointmentDate, appointmentTime) {
  const doctor = await Doctor.findById(doctorId);
  if (!doctor) return false;

  const appointmentDateTime = new Date(appointmentDate);
  const dayName = appointmentDateTime.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
  
  // Check if doctor works on this day
  const workingDay = doctor.workingHours.find(wh => wh.day === dayName && wh.isAvailable);
  if (!workingDay) return false;

  // Check if requested time is within working hours
  const requestedStart = appointmentTime.startTime;
  const requestedEnd = appointmentTime.endTime;
  
  if (requestedStart < workingDay.startTime || requestedEnd > workingDay.endTime) {
    return false;
  }

  return true;
}

module.exports = router;
